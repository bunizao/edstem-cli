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
  "metrics.voteCount", "metrics.replyCount", "metrics.viewCount", "metrics.starCount", "metrics.newReplyCount",
] as const;

function searchSnippets(title: string, body: string, query: string, limit: number) {
  const hits: { source: string; text: string }[] = [];
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  for (const [source, value] of [["body", body], ["title", title]] as const) {
    const text = value.replace(/\s+/g, " ");
    const lower = text.toLowerCase();
    let from = 0;
    while (from < lower.length) {
      let match = Infinity;
      for (const word of words) {
        const index = lower.indexOf(word, from);
        if (index >= 0) match = Math.min(match, index);
      }
      if (!Number.isFinite(match)) break;
      let start = Math.max(from, match - 60);
      if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
      let end = Math.min(text.length, start + 200);
      if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
      if (end <= from) break;
      hits.push({ source, text: (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "") });
      if (hits.length >= limit) return hits;
      from = end;
    }
  }
  return hits;
}

function selectFields(thread: Thread, fields?: readonly string[]) {
  const summary = projectThreadSummary(thread);
  if (!fields) return summary;
  const item = Object.fromEntries(fields.filter(key => Object.hasOwn(summary, key)).map(key => [key, summary[key]]));
  const metrics = fields.filter(key => key.startsWith("metrics.")).map(key => key.slice(8) as keyof Thread["metrics"]);
  if (metrics.length && !fields.includes("metrics")) {
    item.metrics = Object.fromEntries(metrics.map(key => [key, thread.metrics[key]]));
  }
  return item;
}

export async function threadResults(client: EdClient, options: ScanOptions & {
  fields?: readonly string[];
  includeUrl?: boolean;
  format?: "objects" | "compact";
  maxChars?: number;
  maxTokens?: number;
  includeMeta?: boolean;
  includeSnippets?: boolean;
  maxSnippets?: number;
  rankByRelevance?: boolean;
}) {
  const query = options.query?.toLowerCase();
  const project = (thread: Thread) => {
    const item = selectFields(thread, options.fields);
    if (options.includeUrl) item.url = client.threadUrl(thread);
    if (query && (options.includeSnippets || options.maxSnippets)) {
      const hits = searchSnippets(thread.title, thread.document, query, options.maxSnippets ?? 1);
      if (options.maxSnippets) item.snippets = hits;
      else item.snippet = hits[0];
    }
    let score = 0;
    if (query && options.rankByRelevance) {
      const title = thread.title.toLowerCase();
      score = Number(title.includes(query)) * 4 + Number(thread.document.toLowerCase().includes(query)) * 2
        + query.split(/\s+/).filter(word => title.includes(word)).length;
    }
    return { item, score };
  };
  const encode = (values: Record<string, unknown>[]) => {
    if (options.format !== "compact") return { items: values };
    const requested = options.fields?.map(key => key.split(".")[0]!);
    const columns = [...new Set([...(requested ?? []), ...values.flatMap(value => Object.keys(value))])];
    return { columns, rows: values.map(value => columns.map(key => value[key] ?? null)) };
  };
  const budgeted = options.maxChars !== undefined || options.maxTokens !== undefined;
  const envelope = options.includeMeta || options.cursor || budgeted;
  const projected: ReturnType<typeof project>[] = [];
  const pageFits = (rows: readonly { thread: Thread }[]) => {
    for (let i = projected.length; i < rows.length; i++) projected.push(project(rows[i]!.thread));
    return fits(encode(projected.map(row => row.item)), options);
  };
  const scan = options.fresh || envelope
    ? await scanThreads(client, options, budgeted ? pageFits : undefined)
    : undefined;
  const threads = scan ? scan.rows.map(row => row.thread) : await listThreads(client, options);
  const entries = threads.map((thread, i) => projected[i] ?? project(thread));
  // Rank only the consumed prefix so cursors stay in upstream order.
  const render = (count: number) => entries.slice(0, count).sort((a, b) => b.score - a.score).map(row => row.item);
  const items = render(entries.length);
  if (!scan || !envelope) return options.format === "compact" ? encode(items) : items;
  const { stopReason } = scan;
  const complete = stopReason === "end";
  const result = { ...encode(items), meta: { returned: items.length, complete, stopReason,
    ...(!complete && { nextCursor: await scan.cursorAt(scan.offset) }) } };
  if (fits(result, options)) return result;
  let low = 1, high = items.length - 1;
  let best;
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const nextCursor = await scan.cursorAt(scan.rows[count]!.offset);
    const page = { ...encode(render(count)), meta: {
      returned: count, complete: false, stopReason: "budget_limit", nextCursor,
    } };
    if (fits(page, options)) {
      best = page;
      low = count + 1;
    } else high = count - 1;
  }
  if (best) return best;
  throw new EdInputError("First result exceeds the output budget. Select fewer fields or increase the budget.", { code: "BUDGET_TOO_SMALL" });
}

export async function threadStats(client: EdClient, options: Omit<ScanOptions, "limit"> & {
  groupBy?: "category" | "type" | "day";
  top?: number;
  responseSample?: number;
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
      const date = Date.parse(thread.createdAt);
      const key = options.groupBy === "day"
        ? Number.isFinite(date) ? new Date(date).toISOString().slice(0, 10) : "unknown"
        : thread[options.groupBy];
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
  }
  const popular = options.top && scan.rows.map(({ thread }) => ({
    id: thread.id, title: thread.title, replies: thread.metrics.replyCount, votes: thread.metrics.voteCount,
  })).sort((a, b) => b.replies - a.replies || b.votes - a.votes).slice(0, options.top);
  const response = options.responseSample && await firstReplies(client, options.fresh, scan.rows
    .filter(({ thread }) => thread.type === "question").slice(0, options.responseSample).map(row => row.thread.id));
  const complete = scan.stopReason === "end";
  const result = {
    ...counts,
    ...(popular && { popular }),
    ...(response && { firstReply: response }),
    ...(options.groupBy && { groupBy: options.groupBy, groups: Object.fromEntries(groups) }),
    meta: { complete, stopReason: scan.stopReason, ...(!complete && { nextCursor: await scan.cursorAt(scan.offset) }) },
  };
  if (!fits(result, options)) {
    throw new EdInputError("Grouped totals exceed the output budget. Omit groupBy or increase the budget.", { code: "BUDGET_TOO_SMALL" });
  }
  return result;
}

async function firstReplies(client: EdClient, fresh: boolean | undefined, ids: number[]) {
  const times: number[] = [];
  const { errors } = await batchRead(ids, {}, async id => {
    const thread = await client.fetchThread(id, { fresh });
    const start = Date.parse(thread.createdAt);
    let first = Infinity;
    for (const reply of [...thread.answers, ...thread.comments]) {
      const at = Date.parse(reply.createdAt);
      if (at >= start && reply.userId !== thread.userId) first = Math.min(first, at);
    }
    if (Number.isFinite(first)) times.push((first - start) / 1000);
    return { id };
  });
  return { requested: ids.length, measured: times.length, failed: errors.length,
    meanSeconds: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null };
}

export interface ReplyOptions {
  include?: ("post" | "answers" | "comments" | "staffAnswers" | "endorsedAnswers")[];
  prefer?: "staff" | "endorsed";
  maxAnswers?: number;
  maxComments?: number;
}

export function selectedMarkdown(thread: Thread, options: ReplyOptions) {
  const { include, prefer, maxAnswers, maxComments } = options;
  if (!include && !prefer && maxAnswers === undefined && maxComments === undefined) {
    return { text: threadToMarkdown(thread), omitted: false };
  }
  const parts = new Set<string>(include ?? ["post", "answers", "comments"]);
  const answers = thread.answers.filter(answer => parts.has("answers")
    || (parts.has("staffAnswers") && isStaff(answer.author))
    || (parts.has("endorsedAnswers") && answer.isEndorsed));
  if (prefer) {
    const priority = (answer: Comment) => Number(prefer === "staff" ? isStaff(answer.author) : answer.isEndorsed);
    answers.sort((a, b) => priority(b) - priority(a));
  }
  let left = maxComments ?? Infinity;
  let omitted = answers.length > (maxAnswers ?? Infinity);
  const select = (comments: Comment[]): Comment[] => {
    if (!parts.has("comments")) return [];
    const result: Comment[] = [];
    for (const comment of comments) {
      if (!left) { omitted = true; break; }
      left--;
      result.push({ ...comment, comments: select(comment.comments) });
    }
    return result;
  };
  const selected = answers.slice(0, maxAnswers).map(answer => ({ ...answer, comments: select(answer.comments) }));
  const text = threadToMarkdown({ ...thread, answers: selected, comments: select(thread.comments) },
    { includePost: parts.has("post") });
  return { text, omitted };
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

export async function getThreads(client: EdClient, options: ReplyOptions & {
  threadIds: number[];
  fresh?: boolean;
  includeUrl?: boolean;
  view: "triage" | "markdown" | "staff";
  maxCharsPerThread: number;
  maxChars?: number;
  maxTokens?: number;
}) {
  return batchRead(options.threadIds, options, async id => {
    const thread = await client.fetchThread(id, { fresh: options.fresh });
    const source = options.includeUrl ? { url: client.threadUrl(thread) } : {};
    if (options.view === "triage") {
      return { id, ...source, number: thread.number, courseId: thread.courseId, title: thread.title,
        createdAt: thread.createdAt, endorsement: projectEndorsement(thread) };
    }
    if (options.view === "staff") return { ...source, ...preview(id, staffMarkdown(thread), options.maxCharsPerThread) };
    const { text, omitted } = selectedMarkdown(thread, options);
    const result = { ...source, ...preview(id, text, options.maxCharsPerThread) };
    if (omitted) result.truncated = true;
    return result;
  });
}
