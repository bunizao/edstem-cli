import { EdApiError, EdAuthExpiredError, type EdClient } from "./client.js";
import { listThreads, type ThreadListOptions } from "./operations.js";
import { projectEndorsement, projectThreadSummary } from "./projections.js";
import { threadToMarkdown } from "../markdown.js";

export const summaryFields = [
  "id", "number", "title", "type", "category", "courseId", "subcategory",
  "createdAt", "updatedAt", "metrics", "flags",
] as const;

export async function threadResults(client: EdClient, options: ThreadListOptions & {
  fields?: readonly string[];
  includeMeta?: boolean;
}) {
  let capped = false;
  const threads = await listThreads(client, { ...options, onIncomplete: () => { capped = true; } });
  const items = threads.map(thread => {
    const summary = projectThreadSummary(thread);
    if (!options.fields) return summary;
    return Object.fromEntries(options.fields.filter(key => Object.hasOwn(summary, key)).map(key => [key, summary[key]]));
  });
  if (!options.includeMeta) return items;
  // A full page doesn't prove there is another match. Don't invent a next offset
  // from the number returned, since filters apply after the raw stream offset.
  const stopReason = capped ? "scan_limit" : items.length >= options.limit ? "result_limit" : "end";
  return { items, meta: { returned: items.length, complete: stopReason === "end", stopReason } };
}

export async function getThreads(client: EdClient, options: {
  threadIds: number[];
  view: "triage" | "markdown";
  maxCharsPerThread: number;
}) {
  const ids = [...new Set(options.threadIds)];
  const read = async (id: number) => {
    const thread = await client.fetchThread(id);
    if (options.view === "triage") {
      return { id, number: thread.number, courseId: thread.courseId, title: thread.title,
        createdAt: thread.createdAt, endorsement: projectEndorsement(thread) };
    }
    const text = threadToMarkdown(thread);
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
  const items = rows.filter(row => !("error" in row));
  const errors = rows.filter(row => "error" in row);
  return { items, errors, meta: { requested: ids.length, succeeded: items.length, failed: errors.length } };
}
