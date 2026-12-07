import { createWriteStream } from "node:fs";
import { link, mkdir, rename, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { randomUUID } from "node:crypto";

import type { EdClient } from "./ed/client.js";
import type { LessonFile } from "./ed/models.js";

const DOWNLOAD_CONCURRENCY = 6;

export interface LessonFileDownload {
  filename: string;
  path: string;
  bytes: number;
  mediaType?: string;
  slideId?: number;
  url: string;
}

export class LessonDownloadError extends Error {
  readonly kind: "exists" | "response";

  constructor(kind: "exists" | "response", message: string) {
    super(message);
    this.kind = kind;
    this.name = "LessonDownloadError";
  }
}

interface StagedDownload {
  bytes: number;
  fallbackName: string;
  headerName: string;
  mediaType?: string;
  slideId?: number;
  temporary: string;
  url: string;
}

export async function downloadLessonFiles(
  client: EdClient,
  files: LessonFile[],
  options: {
    destination: string;
    force?: boolean;
    onProgress?: (completed: number, total: number, filename: string) => void;
  }
): Promise<LessonFileDownload[]> {
  const destination = resolve(options.destination);
  await mkdir(destination, { recursive: true });
  if (files.length === 0) return [];

  const staged: Array<StagedDownload | undefined> = new Array(files.length);
  const temps = new Set<string>();
  let completed = 0;

  try {
    // Phase 1: stream files concurrently to unique temporary .part files.
    // On first failure, abort in-flight streams and wait for ALL workers to settle
    // before cleanup so no sibling worker can create an orphaned .part file afterwards.
    let nextIdx = 0;
    let hasError = false;
    let firstError: unknown;
    const controller = new AbortController();
    const recordFailure = (error: unknown): void => {
      if (!hasError) {
        hasError = true;
        firstError = error;
        controller.abort(error);
      }
    };
    const worker = async (): Promise<void> => {
      while (!hasError && nextIdx < files.length) {
        const index = nextIdx++;
        const file = files[index]!;
        try {
          const response = await client.fetchFile(file.url, { signal: controller.signal });
          if (hasError) {
            await response.body?.cancel().catch(() => undefined);
            return;
          }
          if (!response.body) {
            throw new LessonDownloadError("response", `Ed returned an empty file body for ${file.filename}.`);
          }
          const headerName = filenameFromContentDisposition(response.headers.get("content-disposition"));
          const temporary = join(destination, `.download-${index}-${randomUUID()}.part`);
          temps.add(temporary);
          const writer = createWriteStream(temporary, { flags: "wx" });
          await pipeline(
            Readable.fromWeb(response.body as unknown as NodeReadableStream),
            writer,
            { signal: controller.signal }
          );
          if (hasError) {
            return;
          }
          const bytes = writer.bytesWritten;
          staged[index] = {
            bytes,
            fallbackName: file.filename,
            headerName,
            mediaType: response.headers.get("content-type") || file.mediaType,
            slideId: file.slideId,
            temporary,
            url: file.url,
          };
          completed += 1;
          options.onProgress?.(completed, files.length, safeFilename(headerName || file.filename));
        } catch (error) {
          recordFailure(error);
          return;
        }
      }
    };

    await Promise.allSettled(
      Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, files.length) }, worker)
    );
    if (hasError) {
      throw firstError;
    }

    // Phase 2: commit filenames in deterministic input order so collisions always resolve predictably.
    const downloads: LessonFileDownload[] = [];
    const reservedNames = new Set<string>();
    for (let i = 0; i < staged.length; i += 1) {
      const item = staged[i]!;
      const filename = uniqueFilename(safeFilename(item.headerName || item.fallbackName), reservedNames);
      const target = join(destination, filename);
      if (options.force) {
        await rename(item.temporary, target);
        temps.delete(item.temporary);
      } else {
        try {
          await link(item.temporary, target);
        } catch (error) {
          if (isNodeError(error, "EEXIST")) {
            throw new LessonDownloadError(
              "exists",
              `File already exists: ${target}. Use --force to replace it.`
            );
          }
          throw error;
        }
        await rm(item.temporary, { force: true });
        temps.delete(item.temporary);
      }
      downloads.push({
        bytes: item.bytes,
        filename,
        mediaType: item.mediaType,
        path: target,
        slideId: item.slideId,
        url: item.url,
      });
    }
    return downloads;
  } finally {
    if (temps.size > 0) {
      await Promise.all([...temps].map((temporary) => rm(temporary, { force: true }).catch(() => undefined)));
    }
  }
}

function filenameFromContentDisposition(value: string | null): string {
  if (!value) return "";
  const encoded = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(value)?.[1]?.trim();
  if (encoded) {
    try {
      return decodeURIComponent(stripQuotes(encoded));
    } catch {
      return stripQuotes(encoded);
    }
  }
  const quoted = /filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(value)?.[1];
  if (quoted) return quoted.replace(/\\(["\\])/g, "$1");
  return stripQuotes(/filename\s*=\s*([^;]+)/i.exec(value)?.[1]?.trim() ?? "");
}

function safeFilename(value: string): string {
  const cleaned = basename(value)
    .replace(/[\u0000-\u001f\u007f]/g, "_")
    .replace(/[\\/]/g, "_")
    .trim();
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "download";
}

function uniqueFilename(filename: string, reserved: Set<string>): string {
  if (!reserved.has(filename)) {
    reserved.add(filename);
    return filename;
  }
  const dot = filename.lastIndexOf(".");
  const base = dot > 0 ? filename.slice(0, dot) : filename;
  const extension = dot > 0 ? filename.slice(dot) : "";
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}${extension}`;
    if (!reserved.has(candidate)) {
      reserved.add(candidate);
      return candidate;
    }
  }
}

function stripQuotes(value: string): string {
  return value.replace(/^"|"$/g, "");
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
