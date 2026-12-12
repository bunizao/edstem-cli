import { EdApiError, EdAuthExpiredError, type EdClient } from "./client.js";
import { listThreads, type ThreadListOptions } from "./operations.js";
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

export async function threadResults(client: EdClient, options: ThreadListOptions & {
  fields?: readonly string[];
  includeMeta?: boolean;
  includeSnippets?: boolean;
}) {
  let capped = false;
  const threads = await listThreads(client, { ...options, onIncomplete: () => { capped = true; } });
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
  if (!options.includeMeta) return items;
  // A full page doesn't prove there is another match. Don't invent a next offset
  // from the number returned, since filters apply after the raw stream offset.
  const stopReason = capped ? "scan_limit" : items.length >= options.limit ? "result_limit" : "end";
  return { items, meta: { returned: items.length, complete: stopReason === "end", stopReason } };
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
  const items = rows.filter(row => !("error" in row));
  const errors = rows.filter(row => "error" in row);
  return { items, errors, meta: { requested: ids.length, succeeded: items.length, failed: errors.length } };
}
