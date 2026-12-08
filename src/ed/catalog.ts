import { defineCatalog, type Catalog, type Operation } from "@bunizao/cli-kit/operations";
import { z } from "zod";

import { MCP_TOOL_CATALOG, type McpToolName } from "../mcp/catalog.js";
import { lessonToMarkdown, slideToMarkdown, threadToMarkdown } from "../markdown.js";
import type { EdClient } from "./client.js";
import { markdownToEdDocument } from "./document.js";
import { listLessonFiles, listThreadFiles } from "./files.js";
import type { LessonFile } from "./models.js";
import {
  assertCommentInThread,
  defaultReplyType,
  listCurrentActivity,
  listGrades,
  listLessons,
  listThreads,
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
  projectThreadSummary,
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
]).describe("Ed course ID, the unit code as Ed shows it, or part of the unit name (see list_courses). Do not assume a code format.");
const THREAD_LIST_SHAPE = {
  answered: z.boolean().optional().describe("Keep answered threads when true, unanswered when false; omit for both."),
  category: z.string().trim().min(1).optional().describe(
    'Exact top-level category as Ed shows it.'
  ),
  courseId: COURSE_REFERENCE,
  limit: z.number().int().positive().max(100).optional().default(30).describe("Maximum threads to return, capped at 100; defaults to 30."),
  offset: z.number().int().min(0).optional().default(0).describe(
    "Threads to skip in the unfiltered Ed stream before filtering."
  ),
  since: z.string().trim().min(1).optional().describe(
    'Only threads created at or after this time: an ISO date such as "2026-09-01", an ISO datetime such as "2026-09-01T10:00:00Z", or a relative offset such as "7d", "12h", or "2w".'
  ),
  sort: z.enum(["new", "old", "top", "hot"]).optional().default("new").describe(
    'Ed sort order. Defaults to "new"; Ed may keep pinned threads ahead of that order.'
  ),
  subcategory: z.string().trim().min(1).optional().describe(
    'Exact second-level subcategory as Ed shows it.'
  ),
  threadType: z.string().trim().min(1).optional().describe(
    'Exact thread type, for example "question" or "post".'
  ),
};
const INCLUDE_HTML = z.boolean().optional().default(false).describe(
  "Also return Ed's XML content; the plain-text document is always returned."
);
export const LESSON_ID = z.number().int().positive().describe(
  "Ed lesson ID as returned by list_lessons."
);
const SLIDE_ID = z.number().int().positive().describe(
  "Ed slide ID as returned by get_lesson."
);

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
  since: since ? parseSinceValue(since) : undefined,
});

export const ED_OPERATIONS: readonly EdOperation[] = [
  operation("get_user", "Get current user", "read", z.object({}), async (client) => {
    const identity = projectIdentity(await client.fetchUser());
    return { ...(identity.user as Record<string, unknown>), courses: identity.courses };
  }),

  operation("list_courses", "List courses", "read", z.object({
    includeArchived: z.boolean().optional().default(false).describe(
      "Also return courses Ed marks as archived; defaults to false."
    ),
  }), async (client, { includeArchived }) => {
    const { courses } = await client.fetchUser();
    return courses
      .filter((course) => includeArchived || course.status.toLowerCase() !== "archived")
      .map(projectCourse);
  }),

  operation("list_lessons", "List lessons", "read", z.object({
    courseId: COURSE_REFERENCE,
    lessonType: z.string().trim().min(1).optional().describe(
      'Exact lesson type, for example "general". Use "all" or omit to include every type.'
    ),
    module: z.string().trim().min(1).optional().describe(
      'Module ID or case-insensitive text from the module name as Ed shows it. Use "all" or omit to include every module.'
    ),
    state: z.string().trim().min(1).optional().describe(
      'Exact availability state, for example "active" or "scheduled". Use "all" or omit to include every state.'
    ),
    status: z.string().trim().min(1).optional().describe(
      'Exact progress status: "unattempted", "attempted", or "completed". Use "all" or omit to include every status.'
    ),
  }), async (client, { courseId, lessonType, module, state, status }) =>
    (await listLessons(client, courseId, { lessonType, module, state, status })).map(projectLessonSummary),
  ["courseId"]),

  operation("list_grades", "List grades", "read", z.object({
    courseId: COURSE_REFERENCE,
    queries: z.array(z.string().trim().min(1)).max(10).optional().default([]).describe(
      "Case-insensitive words that must all appear in the lesson title or module name; at most 10. Omit for every lesson that takes submissions."
    ),
  }), async (client, { courseId, queries }) => (await listGrades(client, courseId, queries)).map(projectGrade),
  ["courseId", "queries"]),

  operation("get_lesson", "Get lesson", "read", z.object({ lessonId: LESSON_ID }), async (client, { lessonId }) =>
    projectLessonDetail(await client.fetchLesson(lessonId)), ["lessonId"]),

  operation("list_lesson_files", "List lesson files", "read", z.object({ lessonId: LESSON_ID }),
    async (client, { lessonId }): Promise<LessonFile[]> => listLessonFiles(await client.fetchLesson(lessonId)), ["lessonId"]),

  operation("list_thread_files", "List thread files", "read", z.object({
    threadId: z.number().int().positive().describe("Global thread ID as returned by list_threads."),
  }), async (client, { threadId }): Promise<LessonFile[]> => listThreadFiles(await client.fetchThread(threadId)), ["threadId"]),

  operation("list_slide_questions", "List slide questions", "read", z.object({ slideId: SLIDE_ID }), async (client, { slideId }) =>
    (await client.fetchSlideQuestions(slideId)).map(projectQuestion), ["slideId"]),

  operation("list_slide_responses", "List slide responses", "read", z.object({ slideId: SLIDE_ID }), async (client, { slideId }) =>
    (await client.fetchSlideQuestionResponses(slideId)).map(projectQuestionResponse), ["slideId"]),

  operation("get_slide", "Get slide", "read", z.object({ slideId: SLIDE_ID }), async (client, { slideId }) =>
    projectSlide(await client.fetchSlide(slideId)), ["slideId"]),

  operation("list_threads", "List threads", "read", z.object(THREAD_LIST_SHAPE), async (client, input) =>
    (await listThreads(client, threadSince(input))).map(projectThreadSummary), ["courseId"]),

  operation("search_threads", "Search threads", "read", z.object({
    ...THREAD_LIST_SHAPE,
    query: z.string().trim().min(1).describe(
      "Words that must all appear, case-insensitively, in the thread title or body."
    ),
  }), async (client, input) => (await listThreads(client, threadSince(input))).map(projectThreadSummary), ["courseId", "query"]),

  operation("get_thread", "Get thread", "read", z.object({
    includeHtml: INCLUDE_HTML,
    threadId: z.number().int().positive().describe(
      "Global Ed thread ID as returned by list_threads; for the number shown inside a course use get_course_thread."
    ),
  }), async (client, { includeHtml, threadId }) => projectThreadDetail(await client.fetchThread(threadId), { includeHtml }), ["threadId"]),

  operation("get_course_thread", "Get thread by course number", "read", z.object({
    courseId: COURSE_REFERENCE,
    includeHtml: INCLUDE_HTML,
    number: z.number().int().positive().describe(
      "One-based thread number as shown inside the course, the #N in the Ed thread list."
    ),
  }), async (client, { courseId, includeHtml, number }) =>
    projectThreadDetail(await client.fetchCourseThread(await resolveCourseId(client, courseId), number), { includeHtml }),
  ["courseId", "number"]),

  operation("list_activity", "List my activity", "read", z.object({
    courseId: COURSE_REFERENCE.optional().describe(
      "Ed course ID, or the course code exactly as Ed shows it, to filter by. Omit for every course."
    ),
    filterType: z.enum(["all", "thread", "answer", "comment"]).optional().default("all").describe(
      'Kind of activity to keep. Defaults to "all".'
    ),
    limit: z.number().int().positive().max(50).optional().default(30).describe(
      "Maximum items, capped at 50; defaults to 30."
    ),
  }), async (client, { courseId, filterType, limit }) =>
    projectActivity(await listCurrentActivity(client, { courseId, filterType, limit })), ["courseId"]),

  operation("read_thread", "Read thread", "read", z.object({
    courseId: COURSE_REFERENCE.optional(),
    number: z.number().int().positive().optional().describe(
      "Course-local thread number; requires courseId."
    ),
    threadId: z.number().int().positive().optional().describe(
      "Global Ed thread ID; use instead of courseId and number."
    ),
  }).refine(
    ({ courseId, number, threadId }) => threadId === undefined
      ? courseId !== undefined && number !== undefined
      : courseId === undefined && number === undefined,
    { message: "Provide either threadId, or both courseId and number." }
  ), async (client, { courseId, number, threadId }): Promise<string> => {
    // The schema refinement guarantees exactly one of the two lookup forms.
    const thread = courseId !== undefined && number !== undefined
      ? await client.fetchCourseThread(await resolveCourseId(client, courseId), number)
      : await client.fetchThread(threadId!);
    return threadToMarkdown(thread);
  }),

  operation("read_lesson", "Read lesson", "read", z.object({
    lessonId: z.number().int().positive().describe("Ed lesson ID."),
  }), async (client, { lessonId }): Promise<string> => lessonToMarkdown(await client.fetchLesson(lessonId)), ["lessonId"]),

  operation("read_slide", "Read slide", "read", z.object({
    slideId: z.number().int().positive().describe("Ed lesson slide ID."),
  }), async (client, { slideId }): Promise<string> => slideToMarkdown(await client.fetchSlide(slideId)), ["slideId"]),

  operation("mark_lessons_read", "Mark lessons read", "progress", z.object({
    all: z.boolean().optional().default(false)
      .describe("Mark every lesson in the course; required when queries is empty."),
    courseId: COURSE_REFERENCE,
    delaySeconds: z.number().min(0).max(10).optional().default(0).describe(
      "Seconds to pause after each slide, 0 to 10; defaults to 0. Raise it to go easy on Ed."
    ),
    queries: z.array(z.string().trim().min(1)).max(10).optional().default([]).describe(
      "Case-insensitive substrings that must all appear in the lesson title or module name; at most 10. When queries is empty, all must be true to mark every lesson of the course."
    ),
  }), (client, { all, courseId, delaySeconds, queries }) => readLessons(client, courseId, queries, { all, delaySeconds }),
  ["courseId", "queries"]),

  operation("submit_slide_answer", "Submit slide answer", "write", z.object({
    amend: z.boolean().optional().default(false).describe(
      "Overwrite an answer already saved for this question; defaults to false."
    ),
    choices: z.array(z.number().int().positive()).min(1).describe(
      "One-based answer indexes as shown by list_slide_questions; pass several for multiple-selection questions."
    ),
    questionId: z.number().int().positive().describe(
      "Ed question ID as returned by list_slide_questions."
    ),
  }), (client, { amend, choices, questionId }) =>
    client.submitSlideAnswer(questionId, choices.map((choice) => choice - 1), { amend }), ["questionId", "choices"]),

  operation("submit_slide", "Submit slide", "write", z.object({
    slideId: SLIDE_ID.describe(
      "Ed slide ID whose saved answers are submitted, as returned by get_lesson."
    ),
  }), (client, { slideId }) => client.submitSlide(slideId), ["slideId"]),

  operation("create_thread", "Create thread", "write", z.object({
    anonymous: z.boolean().optional().default(false).describe(
      "Hide the author name from other students. Staff can still see it."
    ),
    body: z.string().trim().min(1).describe(
      "Post body in Markdown. It is converted to Ed's document format before posting."
    ),
    category: z.string().trim().min(1).optional().describe(
      'Exact top-level category for the course as Ed shows it.'
    ),
    courseId: COURSE_REFERENCE,
    private: z.boolean().optional().default(false).describe(
      "Post privately to course staff instead of the whole course."
    ),
    title: z.string().trim().min(1).describe("Thread title shown in the course thread list."),
    type: z.enum(["question", "post", "announcement"]).describe(
      'Ed thread type. Use "question" to ask, "post" to discuss; "announcement" needs staff rights.'
    ),
  }), async (client, { anonymous, body, category, courseId, private: isPrivate, title, type }) =>
    projectThreadDetail(await client.createThread(
      await resolveCourseId(client, courseId, { fresh: true }),
      { anonymous, category, content: markdownToEdDocument(body), private: isPrivate, title, type }
    )), ["courseId"]),

  operation("reply_thread", "Reply to thread", "write", z.object({
    anonymous: z.boolean().optional().default(false).describe(
      "Hide the author name from other students. Staff can still see it."
    ),
    as: z.enum(["answer", "comment"]).optional().describe(
      'Reply kind. Defaults to "answer" on question threads and "comment" elsewhere.'
    ),
    body: z.string().trim().min(1).describe(
      "Reply body in Markdown. It is converted to Ed's document format before posting."
    ),
    private: z.boolean().optional().default(false).describe(
      "Post privately to course staff instead of the whole course."
    ),
    threadId: z.number().int().positive().describe("Global Ed thread ID to reply to."),
    toCommentId: z.number().int().positive().optional().describe(
      "Reply under this comment of the thread instead of at the top level. "
      + "The comment must belong to threadId."
    ),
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
