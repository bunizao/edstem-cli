import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { downloadLessonFiles } from "./download.js";
import type { EdClient } from "./ed/client.js";
import { listThreadFiles } from "./ed/files.js";
import { compileThreadFilter, type ThreadFilterOptions } from "./ed/filter.js";
import type { Thread } from "./ed/models.js";
import { passedSince } from "./ed/operations.js";
import { threadToMarkdown } from "./markdown.js";

const EXPORT_CONCURRENCY = 6;
const CHECKPOINT_INTERVAL = 50;
const REGEX_META = /[.*+?^${}()|[\]\\]/g;
const URI_EXTRA = /[!'()*]/g;

interface ExportEntry {
  id: number;
  number: number;
  title: string;
  category: string;
  author: string;
  createdAt: string;
  replies: number;
  path: string;
}

interface ExportManifest {
  unit: { id: number };
  exportedAt: string;
  threadIds: number[];
  entries: ExportEntry[];
}

export interface ThreadExportProgress {
  current?: number;
  exported: number;
  files: number;
  message: string;
  skipped: number;
}

export interface ThreadExportOptions extends ThreadFilterOptions {
  courseId: number;
  destination: string;
  limit?: number;
  offset?: number;
  sort: string;
  files?: boolean;
  force?: boolean;
  onProgress?: (status: ThreadExportProgress) => void;
  progress: (message: string) => void;
}

export async function exportThreads(client: EdClient, options: ThreadExportOptions) {
  const dest = resolve(options.destination);
  const manifestPath = join(dest, "manifest.json");
  const previous = await readManifest(manifestPath);
  if (previous && previous.unit.id !== options.courseId) {
    throw new Error(`Archive belongs to unit ${previous.unit.id}; choose another --dest.`);
  }
  await mkdir(join(dest, "threads"), { recursive: true });
  const known = new Map(previous?.entries.map((entry) => [entry.id, entry]) ?? []);
  const entries: ExportEntry[] = [];
  const seen = new Set<number>();
  const started = new Date().toISOString();
  const matchesFilter = compileThreadFilter(options);
  let threads = 0;
  let skipped = 0;
  let files = 0;
  let dirtySinceSave = 0;
  let hasChanged = false;

  const emitProgress = (message: string, current?: number): void => {
    options.progress(message);
    options.onProgress?.({ current, exported: threads, files, message, skipped });
  };

  const saveIndex = async (): Promise<void> => {
    const manifest: ExportManifest = {
      unit: { id: options.courseId },
      exportedAt: started,
      threadIds: entries.map((entry) => entry.id),
      entries,
    };
    await Promise.all([
      writeArchiveFile(join(dest, "index.md"), renderIndex(options.courseId, entries)),
      writeArchiveFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`),
    ]);
    dirtySinceSave = 0;
  };

  try {
    for (let offset = options.offset ?? 0; ; offset += 100) {
      emitProgress(`Listing threads at offset ${offset}.\n`);
      const page = await client.fetchThreads(options.courseId, { limit: 100, offset, sort: options.sort });

      // Collect unique filtered candidates for this page, respecting --limit.
      const candidates: Array<{ path: string; summary: Thread; target: string }> = [];
      const remaining = options.limit === undefined ? Infinity : options.limit - entries.length;
      for (let i = 0; i < page.length && candidates.length < remaining; i += 1) {
        const summary = page[i]!;
        if (seen.has(summary.id) || !matchesFilter(summary)) continue;
        seen.add(summary.id);
        const number = String(summary.number).padStart(4, "0");
        const path = known.get(summary.id)?.path ?? `threads/${number}-${slug(summary.title)}.md`;
        candidates.push({ path, summary, target: join(dest, path) });
      }

      if (candidates.length > 0) {
        // Check existing files concurrently in bulk when not forcing rewrites.
        const existingFlags = options.force
          ? candidates.map(() => false)
          : await Promise.all(candidates.map((item) => exists(item.target)));

        const pageResults: Array<ExportEntry | undefined> = new Array(candidates.length);
        const toExport: Array<{ index: number; item: (typeof candidates)[number] }> = [];

        for (let i = 0; i < candidates.length; i += 1) {
          const item = candidates[i]!;
          if (existingFlags[i]) {
            skipped += 1;
            pageResults[i] = known.get(item.summary.id) ?? indexEntry(item.summary, item.path);
            emitProgress(`Skipping completed thread #${item.summary.number}.\n`, item.summary.number);
          } else {
            toExport.push({ index: i, item });
          }
        }

        // Export missing/forced threads with a sliding-window concurrency pool.
        // If one fails, stop launching new ones but let in-flight writes settle so resume works cleanly.
        let firstError: unknown;
        if (toExport.length > 0) {
          let nextIdx = 0;
          const worker = async (): Promise<void> => {
            while (firstError === undefined && nextIdx < toExport.length) {
              const job = toExport[nextIdx++]!;
              const { summary, path, target } = job.item;
              const number = String(summary.number).padStart(4, "0");
              try {
                emitProgress(`Exporting thread #${summary.number}.\n`, summary.number);
                const thread = await client.fetchThread(summary.id);
                const attachments = listThreadFiles(thread);
                const links = new Map<string, string>();
                for (const file of attachments) {
                  links.set(file.url, file.url);
                }
                if (options.files !== false && attachments.length > 0) {
                  const downloads = await downloadLessonFiles(client, attachments, {
                    destination: join(dest, "files", number),
                    force: true,
                  });
                  files += downloads.length;
                  for (const download of downloads) {
                    const encoded = encodeURIComponent(download.filename).replace(
                      URI_EXTRA,
                      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
                    );
                    links.set(download.url, `../files/${number}/${encoded}`);
                  }
                }
                let markdown = threadToMarkdown(thread);
                if (attachments.length > 0) {
                  markdown = rewriteAttachmentLinks(markdown, links);
                  markdown += `\n## Attachments\n\n${attachments.map((file) =>
                    `- [${escapeCell(file.filename)}](${links.get(file.url)})`).join("\n")}\n`;
                }
                await writeArchiveFile(target, markdown);
                pageResults[job.index] = indexEntry(thread, path);
                threads += 1;
                dirtySinceSave += 1;
                hasChanged = true;
              } catch (error) {
                if (firstError === undefined) firstError = error;
              }
            }
          };

          await Promise.all(
            Array.from({ length: Math.min(EXPORT_CONCURRENCY, toExport.length) }, worker)
          );
        }

        // Append completed entries in deterministic listing order.
        for (let i = 0; i < pageResults.length; i += 1) {
          const entry = pageResults[i];
          if (entry) entries.push(entry);
        }

        if (firstError !== undefined) {
          throw firstError;
        }

        // Periodic checkpoint for huge archives (every 50 newly exported threads).
        if (dirtySinceSave >= CHECKPOINT_INTERVAL) {
          await saveIndex();
        }

        if (options.limit !== undefined && entries.length >= options.limit) {
          break;
        }
      }

      if (page.length < 100 || (options.sort === "new" && passedSince(page, options.since))) break;
    }

    await saveIndex();
    hasChanged = false;
    return { dest, threads, skipped, files };
  } finally {
    // Checkpoint completed progress if an export was interrupted mid-run.
    if (hasChanged && dirtySinceSave > 0) {
      await saveIndex().catch(() => undefined);
    }
  }
}

function rewriteAttachmentLinks(markdown: string, links: Map<string, string>): string {
  for (const [remote, local] of links) {
    if (remote === local || !markdown.includes(remote)) continue;
    const escaped = remote.replace(REGEX_META, "\\$&");
    const angled = `<${remote}>`;
    if (markdown.includes(angled)) {
      markdown = markdown.split(`](${angled}`).join(`](<${local}>`);
      markdown = markdown.replace(
        new RegExp(`(^[ \\t]{0,3}\\[[^\\]\\n]+\\]:[ \\t]*)<${escaped}>`, "gm"),
        (_match, prefix: string) => `${prefix}<${local}>`
      );
      markdown = markdown.split(angled).join(`[Attachment](${local})`);
    }
    if (markdown.includes(remote)) {
      markdown = markdown.replace(new RegExp(`${escaped}(?=$|[\\s)>])`, "g"), () => local);
    }
  }
  return markdown;
}

function indexEntry(thread: Thread, path: string): ExportEntry {
  return {
    id: thread.id,
    number: thread.number,
    title: thread.title,
    category: [thread.category, thread.subcategory].filter(Boolean).join(" / "),
    author: thread.isAnonymous ? "Anonymous" : thread.author?.name || "Unknown",
    createdAt: thread.createdAt,
    replies: thread.metrics.replyCount,
    path,
  };
}

function renderIndex(courseId: number, entries: ExportEntry[]): string {
  const rows = new Array<string>(entries.length);
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    rows[i] = `| ${entry.number} | [${escapeCell(entry.title)}](${entry.path}) | ${escapeCell(entry.category)} | ` +
      `${escapeCell(entry.author)} | ${escapeCell(entry.createdAt)} | ${entry.replies} |`;
  }
  return `# Unit ${courseId} forum\n\n| Number | Title | Category | Author | Date | Replies |\n` +
    `| --- | --- | --- | --- | --- | --- |\n${rows.join("\n")}\n`;
}

function escapeCell(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/[|\[\]]/g, "\\$&").replace(/[\r\n]+/g, " ");
}

function slug(title: string): string {
  return title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "").slice(0, 80) || "thread";
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function readManifest(path: string): Promise<ExportManifest | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const manifest = JSON.parse(raw) as ExportManifest;
  if (!Number.isInteger(manifest.unit?.id) || !Array.isArray(manifest.entries) ||
    manifest.entries.some((entry) => !Number.isInteger(entry.id) ||
      typeof entry.path !== "string" || !/^threads\/[\p{L}\p{N}-]+\.md$/u.test(entry.path))) {
    throw new Error(`Invalid archive manifest in ${path}.`);
  }
  return manifest;
}

async function writeArchiveFile(path: string, content: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx" });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
