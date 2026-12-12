import { defineCatalog, type Catalog, type Operation } from "@bunizao/cli-kit/operations";
import { z } from "zod";

import { MCP_TOOL_CATALOG, type McpToolName } from "../mcp/catalog.js";
import { lessonToMarkdown, slideToMarkdown, validateSlideRange } from "../markdown.js";
import { batchRead, preview } from "./batch.js";
import { getThreads, selectedMarkdown, summaryFields, threadResults, threadStats } from "./agent-threads.js";
import type { EdClient, ReadInfo } from "./client.js";
import { markdownToEdDocument } from "./document.js";
import { listLessonFiles, listThreadFiles } from "./files.js";
import type { LessonFile } from "./models.js";
import {
  assertCommentInThread,
  defaultReplyType,
  listCurrentActivity,
  listGrades,
  listLessons,
  parseSinceValue,
  readLessons,
  resolveCourseId,
} from "./operations.js";
import {
  projectActivity,
  projectComment,
  projectCourse,
  projectIdentity,
  projectLessonDetail,
  projectLessonSummary,
  projectModule,
  projectQuestion,
  projectQuestionResponse,
  projectSlide,
  projectThreadDetail,
  projectGrade,
} from "./projections.js";

// Ed's Operation catalog, published from `edstem-cli/core` (unicorn ADR-0054). The MCP server
// registers these tools from it; the interactive show_* views stay in the server because they
// are MCP Apps, not data. Every handler takes an EdClient, which runs in Node, Bun and Workers.
// Results are JSON, except the read_* tools, which return Markdown text, and the *_files tools,
// which return file links the MCP server also sends as resource links.

export const COURSE_REFERENCE = z.union([
  z.number().int().positive(),
  z.string().trim().min(1),
]).describe("Course ID, unit code as Ed shows it, or unit name.");
const OUTPUT_BUDGET = z.number().int().min(512).max(1_000_000).optional().describe(
  "Maximum serialized JSON characters (UTF-16), including metadata. Enables metadata on lists."
);
const BUDGET = {
  maxChars: OUTPUT_BUDGET,
  maxTokens: z.number().int().min(512).max(1_000_000).optional().describe("Conservative token ceiling using UTF-8 bytes of the JSON result."),
};
const FRESH = z.boolean().optional().describe("Bypass cached reads.");
const DETAIL = {
  fresh: FRESH,
  includeCache: z.boolean().optional().describe("Report cache source and age when available."),
};
const BATCH = {
  ...BUDGET,
  maxCharsPerItem: z.number().int().min(1).max(32000).default(4000).describe("Maximum characters per preview."),
};
const REPLY_OPTIONS = {
  include: z.array(z.enum(["post", "answers", "comments", "staffAnswers", "endorsedAnswers"])).min(1).max(5)
    .optional().describe("Sections for Markdown. Reply filters combine by union."),
  prefer: z.enum(["staff", "endorsed"]).optional().describe("Sort these answers first before applying limits."),
  maxAnswers: z.number().int().nonnegative().optional().describe("Maximum answers in Markdown."),
  maxComments: z.number().int().nonnegative().optional().describe("Shared Markdown comment limit including nested replies."),
};
const SOURCE = z.boolean().optional().describe("Include a regional Ed discussion URL when known.");
const THREAD_LIST_SHAPE = {
  fresh: FRESH,
  includeUrl: SOURCE,
  format: z.enum(["objects", "compact"]).optional().describe("Compact returns columns and positional rows."),
  ...BUDGET,
  hasStaffAnswer: z.boolean().optional().describe("Filter by Ed's staff answer flag. Unknown flags match neither value."),
  unread: z.boolean().optional().describe("True for unseen threads only."),
  fields: z.array(z.enum(summaryFields)).min(1).max(summaryFields.length).optional().describe("Only these summary fields. Include id for follow-up reads."),
  cursor: z.string().min(1).max(96).optional().describe("Resume with meta.nextCursor and the same filters. Omit offset."),
  includeMeta: z.boolean().optional().describe("Return {items, meta} with complete and stopReason. Use for exhaustive searches."),
  answered: z.boolean().optional().describe("True for answered, false for unanswered; omit for both."),
  category: z.string().trim().min(1).optional().describe("Exact top-level category as Ed shows it."),
  courseId: COURSE_REFERENCE,
  limit: z.number().int().positive().max(100).optional().default(30).describe("Max threads (1-100, default 30)."),
  offset: z.number().int().min(0).optional().default(0).describe("Unfiltered stream offset."),
  since: z.string().trim().min(1).optional().describe(
    'Created at/after ISO date/datetime or relative offset ("7d", "12h", "2w").'
  ),
  sort: z.enum(["new", "old", "top", "hot"]).optional().default("new").describe(
    'Sort order (default "new"; pinned threads may stay first).'
  ),
  subcategory: z.string().trim().min(1).optional().describe("Exact second-level subcategory as Ed shows it."),
  threadType: z.string().trim().min(1).optional().describe('Thread type, e.g. "question" or "post".'),
};
const INCLUDE_HTML = z.boolean().optional().default(false).describe("Include Ed XML content.");
export const LESSON_ID = z.number().int().positive().describe("Lesson ID (from list_lessons).");
const SLIDE_ID = z.number().int().positive().describe("Slide ID (from get_lesson).");

/** What one Ed Operation looks like here: a Zod object input, so the MCP server can register it. */
export type EdOperation = Operation<EdClient> & {
  readonly name: McpToolName;
  readonly input: z.ZodType<Record<string, unknown>>;
};

type Kind = "read" | "progress" | "write";

// The catalog's prose is one paragraph per tool; `what` and `when` are its first sentence and its
// "Use when" sentence, for a skill table that wants them apart.
function operation<S extends z.ZodType<Record<string, unknown>>>(
  name: McpToolName,
  title: string,
  kind: Kind,
  input: S,
  run: (client: EdClient, input: z.output<S>) => Promise<unknown>,
  args: readonly string[] = [],
): EdOperation {
  const description = MCP_TOOL_CATALOG.find(([candidate]) => candidate === name)![1];
  const sentences = description.split(/(?<=\.)\s+(?=[A-Z])/);
  const when = sentences.find((sentence) => /^Use (only |first )?when /.test(sentence));
  return {
    name,
    title,
    description,
    what: sentences[0]!,
    when: when?.replace(/^Use (only |first )?when (the user )?/, "").replace(/\.$/, "") ?? title.toLowerCase(),
    input,
    args,
    mutates: kind !== "read",
    // Marking progress again changes nothing; answers, submissions and posts cannot be taken back.
    destructive: kind === "write",
    idempotent: kind !== "write",
    run: run as (client: EdClient, input: Record<string, unknown>) => Promise<unknown>,
  };
}

const threadSince = <T extends { since?: string | undefined }>({ since, ...rest }: T) => ({
  ...rest,
  sinceInput: since,
  since: since ? parseSinceValue(since) : undefined,
});

export const ED_OPERATIONS: readonly EdOperation[] = [
  operation("get_user", "Get current user", "read", z.object({}), async (client) => {
    const identity = projectIdentity(await client.fetchUser());
    return { ...(identity.user as Record<string, unknown>), courses: identity.courses };
  }),

  operation("list_courses", "List courses", "read", z.object({
    includeArchived: z.boolean().optional().default(false).describe("Include archived courses (default false)."),
  }), async (client, { includeArchived }) => {
    const { courses } = await client.fetchUser();
    return courses
      .filter((course) => includeArchived || course.status.toLowerCase() !== "archived")
      .map(projectCourse);
  }),

  operation("list_lessons", "List lessons", "read", z.object({
    courseId: COURSE_REFERENCE,
    lessonType: z.string().trim().min(1).optional().describe('Lesson type, e.g. "general" ("all" or omit for every).'),
    module: z.string().trim().min(1).optional().describe("Module ID or text from module name as Ed shows it."),
    state: z.string().trim().min(1).optional().describe('Availability state, e.g. "active" or "scheduled".'),
    status: z.string().trim().min(1).optional().describe('Progress status: "unattempted", "attempted", or "completed".'),
  }), async (client, { courseId, lessonType, module, state, status }) =>
    (await listLessons(client, courseId, { lessonType, module, state, status })).map(projectLessonSummary),
  ["courseId"]),

  operation("list_grades", "List grades", "read", z.object({
    courseId: COURSE_REFERENCE,
    queries: z.array(z.string().trim().min(1)).max(10).optional().default([]).describe(
      "Words required in lesson title or module name (max 10); omit for all."
    ),
  }), async (client, { courseId, queries }) => (await listGrades(client, courseId, queries)).map(projectGrade),
  ["courseId", "queries"]),

  operation("get_lessons", "Read multiple lessons", "read", z.object({
    ...BATCH,
    fresh: FRESH,
    lessonIds: z.array(LESSON_ID).min(1).max(20).describe("Lesson IDs in reading order."),
    view: z.enum(["outline", "markdown"]).default("outline").describe("Outline or full lesson Markdown."),
  }), async (client, input) => batchRead(input.lessonIds, input, async id =>
    preview(id, lessonToMarkdown(await client.fetchLesson(id, { fresh: input.fresh }), { outline: input.view === "outline" }), input.maxCharsPerItem)
  ), ["lessonIds"]),

  operation("get_slides", "Read multiple slides", "read", z.object({
    ...BATCH,
    slideIds: z.array(SLIDE_ID).min(1).max(20).describe("Slide IDs in reading order."),
  }), async (client, input) => batchRead(input.slideIds, input, async id =>
    preview(id, slideToMarkdown(await client.fetchSlide(id)), input.maxCharsPerItem)
  ), ["slideIds"]),

  operation("get_lesson", "Get lesson", "read", z.object({
    ...DETAIL,
    includeContent: z.boolean().optional().default(true).describe(
      "Include slide content (default true); set false for compact slide-ID discovery."
    ),
    lessonId: LESSON_ID,
  }), async (client, { includeContent, lessonId, fresh, includeCache }) => {
    let cache: ReadInfo | undefined;
    const lesson = await client.fetchLesson(lessonId, { fresh, onRead: info => { cache = info; } });
    return { ...projectLessonDetail(lesson, { includeContent }), ...(includeCache && { cache }) };
  }, ["lessonId"]),

  operation("list_lesson_files", "List lesson files", "read", z.object({ lessonId: LESSON_ID }),
    async (client, { lessonId }): Promise<LessonFile[]> => listLessonFiles(await client.fetchLesson(lessonId)), ["lessonId"]),

  operation("list_thread_files", "List thread files", "read", z.object({
    threadId: z.number().int().positive().describe("Global thread ID."),
  }), async (client, { threadId }): Promise<LessonFile[]> => listThreadFiles(await client.fetchThread(threadId)), ["threadId"]),

  operation("list_slide_questions", "List slide questions", "read", z.object({ slideId: SLIDE_ID }), async (client, { slideId }) =>
    (await client.fetchSlideQuestions(slideId)).map(projectQuestion), ["slideId"]),

  operation("list_slide_responses", "List slide responses", "read", z.object({ slideId: SLIDE_ID }), async (client, { slideId }) =>
    (await client.fetchSlideQuestionResponses(slideId)).map(projectQuestionResponse), ["slideId"]),

  operation("get_slide", "Get slide", "read", z.object({ slideId: SLIDE_ID }), async (client, { slideId }) =>
    projectSlide(await client.fetchSlide(slideId)), ["slideId"]),

  operation("list_threads", "List threads", "read", z.object(THREAD_LIST_SHAPE), async (client, input) =>
    threadResults(client, threadSince(input)), ["courseId"]),

  operation("search_threads", "Search threads", "read", z.object({
    ...THREAD_LIST_SHAPE,
    maxSnippets: z.number().int().min(1).max(5).optional().describe("Request up to five non-overlapping matching excerpts per thread."),
    rankByRelevance: z.boolean().optional().describe("Rank each returned page by phrase and title matches."),
    includeSnippets: z.boolean().optional().describe("Add a short matching body or title excerpt, even with fields."),
    query: z.string().trim().min(1).describe("Words that must all appear (case-insensitive) in title or body."),
  }), async (client, input) =>
    threadResults(client, threadSince(input)), ["courseId", "query"]),

  operation("get_thread_stats", "Count matching threads", "read", z.object(THREAD_LIST_SHAPE)
    .omit({ fields: true, includeMeta: true, limit: true, format: true, includeUrl: true })
    .extend({
      query: z.string().trim().min(1).optional().describe("Same title and body match as search_threads."),
      groupBy: z.enum(["category", "type", "day"]).optional().describe("Count by category, type or UTC creation day."),
      top: z.number().int().min(1).max(10).optional().describe("Most replied-to threads on this page."),
      responseSample: z.number().int().min(1).max(20).optional().describe("Fetch up to this many questions to measure first reply times."),
    }), async (client, input) => threadStats(client, threadSince(input)), ["courseId"]),

  operation("get_threads", "Read multiple threads", "read", z.object({
    fresh: FRESH,
    ...REPLY_OPTIONS,
    includeUrl: SOURCE,
    threadIds: z.array(z.number().int().positive()).min(1).max(20).describe("Global thread IDs, duplicates read once in first-seen order."),
    view: z.enum(["markdown", "triage", "staff"]).default("markdown").describe("Markdown previews, triage summaries, or staff answers and comments only."),
    ...BUDGET,
    maxCharsPerThread: z.number().int().min(1).max(8000).default(1500).describe("Per Markdown preview, in UTF-16 units."),
  }), getThreads, ["threadIds"]),

  operation("get_thread", "Get thread", "read", z.object({
    ...DETAIL,
    includeUrl: SOURCE,
    includeHtml: INCLUDE_HTML,
    threadId: z.number().int().positive().describe("Global thread ID (use get_course_thread for #N)."),
  }), async (client, { includeHtml, fresh, includeUrl, includeCache, threadId }) => {
    let cache: ReadInfo | undefined;
    const options = { fresh, onRead: (info: ReadInfo) => { cache = info; } };
    const thread = await client.fetchThread(threadId, options);
    return { ...projectThreadDetail(thread, { includeHtml }), ...(includeCache && { cache }),
      ...(includeUrl && { url: client.threadUrl(thread) }) };
  }, ["threadId"]),

  operation("get_course_thread", "Get thread by course number", "read", z.object({
    courseId: COURSE_REFERENCE,
    ...DETAIL,
    includeUrl: SOURCE,
    includeHtml: INCLUDE_HTML,
    number: z.number().int().positive().describe("Course-local thread number (#N)."),
  }), async (client, { includeHtml, fresh, includeUrl, includeCache, courseId, number }) => {
    let cache: ReadInfo | undefined;
    const options = { fresh, onRead: (info: ReadInfo) => { cache = info; } };
    const thread = await client.fetchCourseThread(await resolveCourseId(client, courseId, options), number, options);
    return { ...projectThreadDetail(thread, { includeHtml }), ...(includeCache && { cache }),
      ...(includeUrl && { url: client.threadUrl(thread) }) };
  }, ["courseId", "number"]),

  operation("list_activity", "List my activity", "read", z.object({
    courseId: COURSE_REFERENCE.optional().describe("Course ID or code to filter by; omit for all."),
    filterType: z.enum(["all", "thread", "answer", "comment"]).optional().default("all").describe('Activity kind (default "all").'),
    limit: z.number().int().positive().max(50).optional().default(30).describe("Max items (1-50, default 30)."),
  }), async (client, { courseId, filterType, limit }) =>
    projectActivity(await listCurrentActivity(client, { courseId, filterType, limit })), ["courseId"]),

  operation("read_thread", "Read thread", "read", z.object({
    fresh: FRESH,
    ...REPLY_OPTIONS,
    courseId: COURSE_REFERENCE.optional(),
    number: z.number().int().positive().optional().describe("Course-local thread #N (requires courseId)."),
    threadId: z.number().int().positive().optional().describe("Global thread ID (instead of courseId + number)."),
  }).refine(
    ({ courseId, number, threadId }) => threadId === undefined
      ? courseId !== undefined && number !== undefined
      : courseId === undefined && number === undefined,
    { message: "Provide either threadId, or both courseId and number." }
  ), async (client, { courseId, number, threadId, ...options }): Promise<string> => {
    // The schema refinement guarantees exactly one of the two lookup forms.
    const thread = courseId !== undefined && number !== undefined
      ? await client.fetchCourseThread(await resolveCourseId(client, courseId, options), number, options)
      : await client.fetchThread(threadId!, options);
    const { text, omitted } = selectedMarkdown(thread, options);
    return omitted ? text + "\n[Reply limit reached]\n" : text;
  }),

  operation("read_lesson", "Read lesson", "read", z.object({
    fresh: FRESH,
    fromSlide: z.number().int().positive().optional().describe("First 1-based slide index to include."),
    lessonId: LESSON_ID,
    outline: z.boolean().optional().default(false).describe("Return outline and slide index without slide bodies."),
    toSlide: z.number().int().positive().optional().describe("Last 1-based slide index to include."),
  }), async (client, { fresh, fromSlide, lessonId, outline, toSlide }): Promise<string> => {
    validateSlideRange({ fromSlide, toSlide });
    return lessonToMarkdown(await client.fetchLesson(lessonId, { fresh }), { fromSlide, outline, toSlide });
  }, ["lessonId"]),

  operation("read_slide", "Read slide", "read", z.object({
    slideId: SLIDE_ID,
  }), async (client, { slideId }): Promise<string> => slideToMarkdown(await client.fetchSlide(slideId)), ["slideId"]),

  operation("mark_lessons_read", "Mark lessons read", "progress", z.object({
    all: z.boolean().optional().default(false).describe("Mark every lesson (required when queries is empty)."),
    courseId: COURSE_REFERENCE,
    delaySeconds: z.number().min(0).max(10).optional().default(0).describe("Pause per slide in seconds (0-10, default 0)."),
    queries: z.array(z.string().trim().min(1)).max(10).optional().default([]).describe(
      "Substrings required in lesson title or module name (max 10)."
    ),
  }), (client, { all, courseId, delaySeconds, queries }) => readLessons(client, courseId, queries, { all, delaySeconds }),
  ["courseId", "queries"]),

  operation("submit_slide_answer", "Submit slide answer", "write", z.object({
    amend: z.boolean().optional().default(false).describe("Overwrite an already saved answer."),
    choices: z.array(z.number().int().positive()).min(1).describe("One-based choice indexes (from list_slide_questions)."),
    questionId: z.number().int().positive().describe("Question ID (from list_slide_questions)."),
  }), (client, { amend, choices, questionId }) =>
    client.submitSlideAnswer(questionId, choices.map((choice) => choice - 1), { amend }), ["questionId", "choices"]),

  operation("submit_slide", "Submit slide", "write", z.object({
    slideId: SLIDE_ID,
  }), (client, { slideId }) => client.submitSlide(slideId), ["slideId"]),

  operation("create_thread", "Create thread", "write", z.object({
    anonymous: z.boolean().optional().default(false).describe("Hide author from students (visible to staff)."),
    body: z.string().trim().min(1).describe("Markdown body."),
    category: z.string().trim().min(1).optional().describe("Top-level category as Ed shows it."),
    courseId: COURSE_REFERENCE,
    private: z.boolean().optional().default(false).describe("Post privately to staff."),
    title: z.string().trim().min(1).describe("Thread title."),
    type: z.enum(["question", "post", "announcement"]).describe('Thread type ("announcement" requires staff).'),
  }), async (client, { anonymous, body, category, courseId, private: isPrivate, title, type }) =>
    projectThreadDetail(await client.createThread(
      await resolveCourseId(client, courseId, { fresh: true }),
      { anonymous, category, content: markdownToEdDocument(body), private: isPrivate, title, type }
    )), ["courseId"]),

  operation("reply_thread", "Reply to thread", "write", z.object({
    anonymous: z.boolean().optional().default(false).describe("Hide author from students (visible to staff)."),
    as: z.enum(["answer", "comment"]).optional().describe('Reply kind (default "answer" on questions, else "comment").'),
    body: z.string().trim().min(1).describe("Markdown reply body."),
    private: z.boolean().optional().default(false).describe("Post privately to staff."),
    threadId: z.number().int().positive().describe("Global thread ID."),
    toCommentId: z.number().int().positive().optional().describe("Reply under this comment ID on threadId."),
  }), async (client, { anonymous, as, body, private: isPrivate, threadId, toCommentId }) => {
    let replyType = as;
    if (toCommentId !== undefined || replyType === undefined) {
      const thread = await client.fetchThread(threadId, { fresh: true });
      if (toCommentId !== undefined) {
        assertCommentInThread(thread, toCommentId);
      }
      replyType ??= defaultReplyType(thread.type);
    }
    const input = {
      anonymous,
      content: markdownToEdDocument(body),
      private: isPrivate,
      type: replyType,
    };
    const comment = toCommentId === undefined
      ? await client.createThreadReply(threadId, input)
      : await client.createCommentReply(toCommentId, input);
    return { ...projectComment(comment), threadId };
  }, ["threadId"]),

  operation("list_modules", "List lesson modules", "read", z.object({ courseId: COURSE_REFERENCE }), async (client, { courseId }) => {
    const { lessons, modules } = await client.fetchLessons(await resolveCourseId(client, courseId));
    const counts = new Map<number, number>();
    for (const lesson of lessons) {
      counts.set(lesson.moduleId, (counts.get(lesson.moduleId) ?? 0) + 1);
    }
    return modules.map((module) => projectModule(module, counts.get(module.id) ?? 0));
  }, ["courseId"]),
];

/** Tools that publish to a course, which a server can gate apart from other writes. */
export const POSTING_OPERATIONS: ReadonlySet<McpToolName> = new Set(["create_thread", "reply_thread"]);

export const edCatalog: Catalog<EdClient> = defineCatalog("ed", ED_OPERATIONS);
