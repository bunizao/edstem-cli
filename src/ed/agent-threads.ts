import { EdApiError, EdAuthExpiredError, type EdClient } from "./client.js";
import { scanThreads, type ScanOptions } from "./thread-scan.js";
import { EdInputError, listThreads } from "./operations.js";
import type { Comment, Thread } from "./models.js";
import { isStaff, projectEndorsement, projectThreadSummary } from "./projections.js";
import { renderEdText, threadToMarkdown } from "../markdown.js";

export const summaryFields = [
  "id", "number", "title", "type", "category", "courseId", "subcategory",
  "createdAt", "updatedAt", "metrics", "flags",
] as const;

function searchSnippet(title: string, body: string, query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  for (const [source, value] of [["body", body], ["title", title]] as const) {
    const text = value.replace(/\s+/g, " ");
    const lower = text.toLowerCase();
    const match = words.map(word => lower.indexOf(word)).find(index => index >= 0);
    if (match === undefined) continue;
    let start = Math.max(0, match - 60);
    if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
    let end = Math.min(text.length, start + 200);
    if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
    return { source, text: (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "") };
  }
}

export async function threadResults(client: EdClient, options: ScanOptions & {
  fields?: readonly string[];
  maxChars?: number;
  includeMeta?: boolean;
  includeSnippets?: boolean;
}) {
  const scan = options.includeMeta || options.cursor || options.maxChars ? await scanThreads(client, options) : undefined;
  const threads = scan ? scan.rows.map(row => row.thread) : await listThreads(client, options);
  const items = threads.map(thread => {
    const summary = projectThreadSummary(thread);
    const item = options.fields
      ? Object.fromEntries(options.fields.filter(key => Object.hasOwn(summary, key)).map(key => [key, summary[key]]))
      : summary;
    if (options.includeSnippets && options.query) {
      item.snippet = searchSnippet(thread.title, thread.document, options.query);
    }
    return item;
  });
  if (!scan) return items;
  const { stopReason } = scan;
  const complete = stopReason === "end";
  const result = { items, meta: { returned: items.length, complete, stopReason,
    ...(!complete && { nextCursor: await scan.cursorAt(scan.offset) }) } };
  if (!options.maxChars || JSON.stringify(result).length <= options.maxChars) return result;

  // Measure encoded rows, including JSON escaping. Sign only the chosen continuation.
  const sizes = items.map(item => JSON.stringify(item).length);
  let size = sizes.reduce((sum, length) => sum + length + 1, -1);
  for (let count = items.length - 1; count > 0; count--) {
    size -= sizes[count]! + 1;
    const offset = scan.rows[count]!.offset;
    const meta = { returned: count, complete: false, stopReason: "budget_limit",
      nextCursor: offset + "." + (options.since?.getTime() ?? "x") + "." + "0".repeat(32) };
    if (size + JSON.stringify({ items: [], meta }).length > options.maxChars) continue;
    meta.nextCursor = await scan.cursorAt(offset);
    const page = { items: items.slice(0, count), meta };
    if (JSON.stringify(page).length <= options.maxChars) return page;
  }
  throw new EdInputError("First result exceeds maxChars. Select fewer fields or increase maxChars.");
}

export async function threadStats(client: EdClient, options: Omit<ScanOptions, "limit"> & {
  groupBy?: "category" | "type";
  maxChars?: number;
}) {
  const scan = await scanThreads(client, { ...options, limit: Infinity });
  const counts = { total: 0, questions: 0, answered: 0, unanswered: 0, unread: 0, staffAnswered: 0 };
  const groups = new Map<string, number>();
  for (const { thread } of scan.rows) {
    counts.total++;
    if (thread.type === "question") {
      counts.questions++;
      if (thread.isAnswered) counts.answered++;
      else counts.unanswered++;
    }
    if (!thread.isSeen) counts.unread++;
    if (thread.isStaffAnswered) counts.staffAnswered++;
    if (options.groupBy) {
      const key = thread[options.groupBy];
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
  }
  const complete = scan.stopReason === "end";
  const result = {
    ...counts,
    ...(options.groupBy && { groupBy: options.groupBy, groups: Object.fromEntries(groups) }),
    meta: { complete, stopReason: scan.stopReason, ...(!complete && { nextCursor: await scan.cursorAt(scan.offset) }) },
  };
  if (options.maxChars && JSON.stringify(result).length > options.maxChars) {
    throw new EdInputError("Grouped totals exceed maxChars. Omit groupBy or increase maxChars.");
  }
  return result;
}

function staffMarkdown(thread: Thread): string {
  const replies: string[] = [];
  const visit = (comment: Comment) => {
    if (isStaff(comment.author)) {
      replies.push(`## ${comment.type} #${comment.id}\n\n${renderEdText(comment.document || comment.content)}`);
    }
    comment.comments.forEach(visit);
  };
  thread.answers.forEach(visit);
  thread.comments.forEach(visit);
  return replies.join("\n\n");
}

export async function getThreads(client: EdClient, options: {
  threadIds: number[];
  view: "triage" | "markdown" | "staff";
  maxCharsPerThread: number;
  maxChars?: number;
}) {
  const ids = [...new Set(options.threadIds)];
  const read = async (id: number) => {
    const thread = await client.fetchThread(id);
    if (options.view === "triage") {
      return { id, number: thread.number, courseId: thread.courseId, title: thread.title,
        createdAt: thread.createdAt, endorsement: projectEndorsement(thread) };
    }
    const text = options.view === "staff" ? staffMarkdown(thread) : threadToMarkdown(thread);
    let end = Math.min(text.length, options.maxCharsPerThread);
    // Keep surrogate pairs intact at the preview boundary.
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    return { id, markdown: text.slice(0, end), truncated: end < text.length };
  };
  const rows: Array<Awaited<ReturnType<typeof read>> | { id: number; error: string; status: number }> = [];
  let next = 0;
  let stopped = false;
  async function worker() {
    while (!stopped && next < ids.length) {
      const index = next++;
      const id = ids[index]!;
      try {
        rows[index] = await read(id);
      } catch (error) {
        if (!(error instanceof EdApiError) || error instanceof EdAuthExpiredError || error.kind === "base_url") {
          stopped = true;
          throw error;
        }
        rows[index] = { id, error: error.kind, status: error.statusCode };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
  function payload(count: number) {
    const selected = rows.slice(0, count);
    const items = selected.filter(row => !("error" in row));
    const errors = selected.filter(row => "error" in row);
    return { items, errors, meta: { requested: ids.length, succeeded: items.length, failed: errors.length,
      ...(count < ids.length && { stopReason: "budget_limit", remainingIds: ids.slice(count) }) } };
  }
  const budget = options.maxChars;
  const full = payload(rows.length);
  if (!budget || JSON.stringify(full).length <= budget) return full;
  // Keep errors and successful rows in the same input prefix. Retry the suffix by ID.
  for (let count = rows.length - 1; count > 0; count--) {
    const page = payload(count);
    if (JSON.stringify(page).length <= budget) return page;
  }
  const first = rows[0]!;
  if ("markdown" in first && typeof first.markdown === "string") {
    const original = first.markdown;
    first.truncated = true;
    first.markdown = "";
    const page = payload(1);
    const space = budget - JSON.stringify(page).length;
    if (space >= 0) {
      let length = 0;
      for (const char of original) {
        length += JSON.stringify(char).length - 2;
        if (length > space) break;
        first.markdown += char;
      }
      return page;
    }
  }
  throw new EdInputError("First batch result exceeds maxChars. Increase maxChars or request fewer IDs.");
}
