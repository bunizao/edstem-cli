import { batchRead, fits, preview } from "./batch.js";
import type { EdClient } from "./client.js";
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
  maxTokens?: number;
  includeMeta?: boolean;
  includeSnippets?: boolean;
}) {
  const scan = options.includeMeta || options.cursor || options.maxChars || options.maxTokens ? await scanThreads(client, options) : undefined;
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
  if (fits(result, options)) return result;
  let low = 1, high = items.length - 1;
  let best;
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const nextCursor = await scan.cursorAt(scan.rows[count]!.offset);
    const page = { items: items.slice(0, count), meta: {
      returned: count, complete: false, stopReason: "budget_limit", nextCursor,
    } };
    if (fits(page, options)) {
      best = page;
      low = count + 1;
    } else high = count - 1;
  }
  if (best) return best;
  throw new EdInputError("First result exceeds the output budget. Select fewer fields or increase the budget.");
}

export async function threadStats(client: EdClient, options: Omit<ScanOptions, "limit"> & {
  groupBy?: "category" | "type";
  maxChars?: number;
  maxTokens?: number;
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
  if (!fits(result, options)) {
    throw new EdInputError("Grouped totals exceed the output budget. Omit groupBy or increase the budget.");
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
  maxTokens?: number;
}) {
  return batchRead(options.threadIds, options, async id => {
    const thread = await client.fetchThread(id);
    if (options.view === "triage") {
      return { id, number: thread.number, courseId: thread.courseId, title: thread.title,
        createdAt: thread.createdAt, endorsement: projectEndorsement(thread) };
    }
    const text = options.view === "staff" ? staffMarkdown(thread) : threadToMarkdown(thread);
    return preview(id, text, options.maxCharsPerThread);
  });
}
