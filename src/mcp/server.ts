import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import {
  getUiCapability,
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";

import { toolDefinition } from "@bunizao/cli-kit/operations";

import { EdApiError, EdAuthExpiredError, type EdClient } from "../ed/client.js";
import { COURSE_REFERENCE, ED_OPERATIONS, LESSON_ID, POSTING_OPERATIONS } from "../ed/catalog.js";
import type { LessonFile } from "../ed/models.js";
import { EdCourseNotFoundError, EdInputError } from "../ed/operations.js";
import { VERSION } from "../version.js";
import { toolDescription } from "./catalog.js";
import {
  buildForumCatchup,
  buildLessonGuide,
  buildLessonProgress,
  buildThreadActivity,
  type WidgetResult,
} from "./widgets.js";

// Annotations come from the catalog: only Ed is reached, so openWorldHint is false everywhere.
const READ_ONLY = toolDefinition(ED_OPERATIONS[0]!).annotations;
const FILE_OPERATIONS: ReadonlySet<string> = new Set(["list_lesson_files", "list_thread_files"]);
const COURSE_LIST_OPERATIONS: ReadonlySet<string> = new Set([
  "list_lessons",
  "list_threads",
  "search_threads",
]);
const THREAD_DETAIL_OPERATIONS: ReadonlySet<string> = new Set(["get_thread", "get_course_thread"]);

type ToolMode = "read" | "write" | "post";

const OPERATION_SPECS = ED_OPERATIONS.map((operation) => ({
  annotations: toolDefinition(operation).annotations,
  config: {
    annotations: toolDefinition(operation).annotations,
    description: operation.description!,
    title: operation.title!,
  },
  isEmpty: isEmptyObject(operation.input),
  isFileOp: FILE_OPERATIONS.has(operation.name),
  mode: (!operation.mutates ? "read" : POSTING_OPERATIONS.has(operation.name) ? "post" : "write") as ToolMode,
  operation,
}));

const TRIAGE_PROMPT_SCHEMA = z.object({
  courseId: z.string().describe(
    "Ed course ID, or the course code exactly as Ed shows it (see list_courses)."
  ),
  limit: z.string().optional().describe(
    "Maximum threads to triage, capped at 100; defaults to 30."
  ),
});

const TEACH_PROMPT_SCHEMA = z.object({
  courseId: z.string().describe(
    "Ed course ID, the unit code as Ed shows it, or part of the unit name (see list_courses)."
  ),
  lesson: z.string().describe("Words from the lesson or module title, for example a topic name."),
});

const FORUM_CATCHUP_SCHEMA = z.object({
  courseId: COURSE_REFERENCE,
  days: z.number().int().min(1).max(60).optional().default(14).describe("Days to look back (1-60, default 14)."),
});

const THREAD_ACTIVITY_SCHEMA = z.object({
  courseId: COURSE_REFERENCE,
  weeks: z.number().int().min(1).max(26).optional().default(12).describe("Weeks to chart (1-26, default 12)."),
});

const LESSON_PROGRESS_SCHEMA = z.object({ courseId: COURSE_REFERENCE });

const LESSON_GUIDE_SCHEMA = z.object({
  lessonId: LESSON_ID,
  quiz: z.array(z.object({
    answer: z.number().int().min(0).describe("Zero-based correct option index."),
    options: z.array(z.string().trim().min(1).max(200)).min(2).max(5).describe("2-5 answer choices."),
    question: z.string().trim().min(1).max(400).describe("Practice question (1-2 sentences)."),
    section: z.number().int().min(0).describe("Zero-based section index tested."),
    why: z.string().trim().min(1).max(300).describe("One-line explanation."),
  })).max(8).optional().default([]).describe("Original practice questions (never Ed's own quiz questions)."),
  sections: z.array(z.object({
    points: z.array(z.string().trim().min(1).max(300)).min(1).max(5).describe("2-4 short key points."),
    title: z.string().trim().min(1).max(80).describe("Section heading."),
  })).min(1).max(8).describe("Guide sections in teaching order."),
});

export interface McpToolContext {
  http?: {
    authInfo?: AuthInfo;
  };
}

const BUDGET_TOOLS = new Set(["list_threads", "search_threads", "get_thread_stats", "get_threads", "get_lessons", "get_slides"]);

export interface EdMcpRuntime {
  profile?: string;
  defaultMaxTokens?: string;
  authErrorExtra?: (context: McpToolContext) => Record<string, unknown>;
  /** Gate for tools that publish content to a course; defaults to canWrite. */
  canPost?: (context: McpToolContext) => boolean;
  canWrite: (context: McpToolContext) => boolean;
  getClient: (context: McpToolContext) => EdClient | Promise<EdClient>;
  mapError?: (
    error: unknown,
    context: McpToolContext
  ) => { extra?: Record<string, unknown>; message: string; type: string } | undefined;
  onAuthExpired?: (context: McpToolContext) => void | Promise<void>;
  onMutation?: (context: McpToolContext, client: EdClient) => void | Promise<void>;
  /** Register interactive show_* tools: true (default), false, or "auto" (expose in tools/list only to UI-capable clients). */
  widgets?: boolean | "auto";
}

const WIDGET_URI = "ui://edstem/widget.html";
const WIDGET_UI_META = { _meta: { ui: { resourceUri: WIDGET_URI } } };
/**
 * The widget payload rides in the result's _meta, not structuredContent: ChatGPT
 * shows structuredContent to the model, and the text content already covers it.
 */
export const WIDGET_VIEW_KEY = "edstem/view";
const SERVER_INSTRUCTIONS = [
  "Ed Discussion for one signed-in student: courses, forum threads, lessons and their own grades.",
  "Prefer the show_* tools when the answer would otherwise be a long list or table:",
  "show_forum_catchup for what the user missed, show_thread_activity for what the forum is about over time,",
  "show_lesson_progress for what is left in the lessons, show_lesson_guide to teach a lesson.",
  "They render an interactive view in hosts that support MCP Apps and return the same data as text elsewhere.",
  "After one, add a sentence or two of interpretation instead of repeating what the view shows.",
  "Use list_* and read_* instead when the user asks for plain text or you need specific fields.",
].join(" ");

type ListedTool = {
  inputSchema?: Record<string, unknown>;
  name: string;
  [key: string]: unknown;
};

type ToolsListResult = {
  tools: ListedTool[];
  [key: string]: unknown;
};

const WRITE_TOOL_NAMES = new Set<string>(
  OPERATION_SPECS.filter((spec) => spec.mode !== "read").map((spec) => spec.operation.name)
);
const POST_TOOL_NAMES = new Set<string>(
  OPERATION_SPECS.filter((spec) => spec.mode === "post").map((spec) => spec.operation.name)
);

const profiles = z.enum(["full", "minimal", "student", "research", "readonly"]);
type Profile = z.infer<typeof profiles>;

const minimal = new Set(["list_courses", "list_threads", "search_threads", "read_thread", "list_lessons", "read_lesson"]);
const research = new Set([...minimal, "get_thread_stats", "get_threads", "get_thread", "get_course_thread",
  "get_lessons", "get_slides", "read_slide", "list_thread_files", "list_lesson_files", "list_modules"]);
const student = new Set([...research, "list_grades", "list_activity", "get_lesson", "list_slide_questions",
  "list_slide_responses", "mark_lessons_read", "submit_slide_answer", "submit_slide"]);

function enabled(profile: Profile, operation: typeof ED_OPERATIONS[number]) {
  switch (profile) {
    case "minimal": return minimal.has(operation.name);
    case "research": return research.has(operation.name);
    case "student": return student.has(operation.name);
    case "readonly": return !operation.mutates;
    case "full": return true;
  }
}

const cachedBaseToolsList = new Map<string, ToolsListResult>();
const cachedFilteredToolsList = new Map<string, ToolsListResult>();

function stripSchemaNoise(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(stripSchemaNoise);
  }
  if (!node || typeof node !== "object") {
    return node;
  }
  const record = node as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === "$schema") continue;
    if (key === "maximum" && value === Number.MAX_SAFE_INTEGER) continue;
    if (key === "minimum" && value === Number.MIN_SAFE_INTEGER) continue;
    cleaned[key] = stripSchemaNoise(value);
  }
  return cleaned;
}

function cleanToolsListResult(raw: ToolsListResult): ToolsListResult {
  return {
    ...raw,
    tools: raw.tools.map((tool) => ({
      ...tool,
      ...(tool.inputSchema ? { inputSchema: stripSchemaNoise(tool.inputSchema) as Record<string, unknown> } : {}),
    })),
  };
}

function filterToolsListResult(
  base: ToolsListResult,
  catalogKey: string,
  allowWrite: boolean,
  allowPost: boolean,
  showWidgets: boolean
): ToolsListResult {
  const key = `${catalogKey}:${allowWrite}:${allowPost}:${showWidgets}`;
  const cached = cachedFilteredToolsList.get(key);
  if (cached) return cached;
  const filtered: ToolsListResult = {
    ...base,
    tools: base.tools.filter((tool) => {
      if (!showWidgets && tool.name.startsWith("show_")) return false;
      if (!allowWrite && WRITE_TOOL_NAMES.has(tool.name)) return false;
      if (!allowPost && POST_TOOL_NAMES.has(tool.name)) return false;
      return true;
    }),
  };
  cachedFilteredToolsList.set(key, filtered);
  return filtered;
}

function shouldShowWidgets(server: McpServer, widgetsMode: boolean | "auto"): boolean {
  if (widgetsMode === true) return true;
  if (widgetsMode === false) return false;
  const uiCapability = getUiCapability(server.server.getClientCapabilities());
  return Boolean(uiCapability?.mimeTypes?.includes(RESOURCE_MIME_TYPE));
}

function memoizeToolsList(
  server: McpServer,
  runtime: EdMcpRuntime,
  widgetsMode: boolean | "auto"
): void {
  const catalogKey = `${runtime.profile ?? "full"}:${widgetsMode !== false}`;
  const internal = server.server as unknown as {
    _requestHandlers?: Map<string, (...args: unknown[]) => unknown>;
  };
  const original = internal._requestHandlers?.get("tools/list");
  if (typeof original === "function") {
    const projectForRequest = (base: ToolsListResult, extra: McpToolContext): ToolsListResult => {
      const allowWrite = runtime.canWrite(extra);
      const allowPost = allowWrite && (runtime.canPost ?? runtime.canWrite)(extra);
      const showWidgets = shouldShowWidgets(server, widgetsMode);
      return filterToolsListResult(base, catalogKey, allowWrite, allowPost, showWidgets);
    };

    internal._requestHandlers!.set("tools/list", (...args: unknown[]) => {
      const extra = (args[1] ?? {}) as McpToolContext;
      const cached = cachedBaseToolsList.get(catalogKey);
      if (cached !== undefined) {
        return projectForRequest(cached, extra);
      }
      const result = original(...args);
      if (result && typeof (result as Promise<unknown>).then === "function") {
        return (result as Promise<ToolsListResult>).then((resolved) => {
          const cleaned = cleanToolsListResult(resolved);
          cachedBaseToolsList.set(catalogKey, cleaned);
          return projectForRequest(cleaned, extra);
        });
      }
      const cleaned = cleanToolsListResult(result as ToolsListResult);
      cachedBaseToolsList.set(catalogKey, cleaned);
      return projectForRequest(cleaned, extra);
    });
  }

  // In "auto" mode, gate widget-dependent prompts (teach_lesson) on the same UI capability
  // as show_* widget tools so non-UI clients never see prompts that require hidden tools.
  if (widgetsMode === "auto") {
    const originalPromptsList = internal._requestHandlers?.get("prompts/list");
    if (typeof originalPromptsList === "function") {
      const filterPrompts = (resolved: { prompts: Array<{ name: string }> }) => {
        if (shouldShowWidgets(server, widgetsMode)) return resolved;
        return {
          ...resolved,
          prompts: resolved.prompts.filter((prompt) => prompt.name !== "teach_lesson"),
        };
      };
      internal._requestHandlers!.set("prompts/list", (...args: unknown[]) => {
        const result = originalPromptsList(...args);
        if (result && typeof (result as Promise<unknown>).then === "function") {
          return (result as Promise<{ prompts: Array<{ name: string }> }>).then(filterPrompts);
        }
        return filterPrompts(result as { prompts: Array<{ name: string }> });
      });
    }
  }
}

export function createEdMcpServer(runtime: EdMcpRuntime): McpServer {
  const defaultMaxTokens = runtime.defaultMaxTokens
    ? z.coerce.number().int().min(512).max(1_000_000).parse(runtime.defaultMaxTokens)
    : undefined;
  const profile = profiles.parse(runtime.profile?.trim() || "full");
  const widgetsMode: boolean | "auto" = profile === "minimal" || profile === "research"
    ? false : runtime.widgets ?? true;
  const registerWidgetTools = widgetsMode !== false;
  const server = new McpServer(
    { name: "edstem", version: VERSION },
    widgetsMode === true ? { instructions: SERVER_INSTRUCTIONS } : {}
  );

  // Every data tool comes from the Operation catalog that edstem-cli/core publishes.
  for (const spec of OPERATION_SPECS) {
    const { config, isEmpty, isFileOp, mode, operation } = spec;
    if (!enabled(profile, operation)) continue;
    const call = (input: Record<string, unknown>, extra: McpToolContext) => runTool(runtime, extra, mode, async (client) => {
      const args = defaultMaxTokens && BUDGET_TOOLS.has(operation.name) && input.maxTokens === undefined
        ? { ...input, maxTokens: defaultMaxTokens } : input;
      const result = await operation.run(client, args);
      if (typeof result === "string") return textResult(result);
      if (isFileOp) return fileLinksResult(result as LessonFile[]);
      return compactMcpPayload(operation.name, input, result);
    });
    // A tool without arguments registers without a schema, so tools/list keeps its plain empty object.
    if (isEmpty) {
      server.registerTool(operation.name, config, (extra) => call({}, extra));
    } else {
      server.registerTool(operation.name, { ...config, inputSchema: operation.input }, (input, extra) => call(input, extra));
    }
  }

  if (profile !== "minimal") server.registerPrompt(
    "triage_unanswered",
    {
      argsSchema: TRIAGE_PROMPT_SCHEMA,
      description: "Triage the unanswered threads of one course into a table of next steps.",
      title: "Triage unanswered threads",
    },
    ({ courseId, limit }) => ({
      messages: [{
        content: { text: triagePrompt(courseId, limit), type: "text" as const },
        role: "user" as const,
      }],
    })
  );

  if (registerWidgetTools) {
    registerWidgets(server, runtime, widgetsMode);
  }

  memoizeToolsList(server, runtime, widgetsMode);
  return server;
}

function registerWidgets(
  server: McpServer,
  runtime: EdMcpRuntime,
  widgetsMode: boolean | "auto"
): void {
  // Lazy-load the 528 KB bundled widget HTML only when an MCP App host actually reads it.
  registerAppResource(
    server,
    "Ed widget",
    WIDGET_URI,
    { description: "Interactive views for the show_* tools." },
    async () => {
      const { WIDGET_HTML } = await import("./widget-html.generated.js");
      return {
        contents: [{ mimeType: RESOURCE_MIME_TYPE, text: WIDGET_HTML, uri: WIDGET_URI }],
      };
    }
  );

  server.registerPrompt(
    "teach_lesson",
    {
      argsSchema: TEACH_PROMPT_SCHEMA,
      description: "Teach one lesson as a step-through guide with a short practice quiz.",
      title: "Teach me a lesson",
    },
    ({ courseId, lesson }) => ({
      messages: [{
        content: {
          text: teachPrompt(courseId, lesson, shouldShowWidgets(server, widgetsMode)),
          type: "text" as const,
        },
        role: "user" as const,
      }],
    })
  );

  registerAppTool(
    server,
    "show_forum_catchup",
    {
      ...WIDGET_UI_META,
      annotations: READ_ONLY,
      description: toolDescription("show_forum_catchup"),
      inputSchema: FORUM_CATCHUP_SCHEMA,
      title: "Catch up on the forum",
    },
    async ({ courseId, days }, extra) => runTool(runtime, extra, "read", async (client) =>
      widgetResult(await buildForumCatchup(client, courseId, days))
    )
  );

  registerAppTool(
    server,
    "show_thread_activity",
    {
      ...WIDGET_UI_META,
      annotations: READ_ONLY,
      description: toolDescription("show_thread_activity"),
      inputSchema: THREAD_ACTIVITY_SCHEMA,
      title: "Chart forum activity",
    },
    async ({ courseId, weeks }, extra) => runTool(runtime, extra, "read", async (client) =>
      widgetResult(await buildThreadActivity(client, courseId, weeks))
    )
  );

  registerAppTool(
    server,
    "show_lesson_progress",
    {
      ...WIDGET_UI_META,
      annotations: READ_ONLY,
      description: toolDescription("show_lesson_progress"),
      inputSchema: LESSON_PROGRESS_SCHEMA,
      title: "Show lesson progress",
    },
    async ({ courseId }, extra) => runTool(runtime, extra, "read", async (client) =>
      widgetResult(await buildLessonProgress(client, courseId))
    )
  );

  registerAppTool(
    server,
    "show_lesson_guide",
    {
      ...WIDGET_UI_META,
      annotations: READ_ONLY,
      description: toolDescription("show_lesson_guide"),
      inputSchema: LESSON_GUIDE_SCHEMA,
      title: "Teach a lesson",
    },
    async (input, extra) => runTool(runtime, extra, "read", async (client) =>
      widgetResult(await buildLessonGuide(client, input))
    )
  );
}

function isEmptyObject(schema: z.ZodType): boolean {
  return schema instanceof z.ZodObject && Object.keys(schema.shape).length === 0;
}

function widgetResult(result: WidgetResult): ToolResult {
  return { _meta: { [WIDGET_VIEW_KEY]: result.view }, content: [{ type: "text", text: result.text }] };
}

function teachPrompt(courseId: string, lesson: string, useWidget = true): string {
  const step3 = useWidget
    ? "3. Call show_lesson_guide with 3 to 6 sections of 2 to 4 short points in teaching order, and 3 to 6 " +
      "multiple-choice practice questions you wrote yourself, each tied to the section it tests."
    : "3. Present a clear step-through Markdown guide with 3 to 6 sections of 2 to 4 short points in teaching " +
      "order, followed by 3 to 6 multiple-choice practice questions you wrote yourself, each tied to the section it tests.";
  return [
    `Teach me "${lesson}" from course ${courseId}.`,
    "",
    `1. Call list_lessons with courseId=${courseId} and pick the lesson whose title or module best matches; ` +
      "if several match, prefer the unfinished one that opened first.",
    "2. Call read_lesson on it.",
    step3,
    "Never copy, answer or hint at the lesson's own Ed quiz questions; Ed marks them.",
    "Afterwards say one line and let me work through it.",
  ].join("\n");
}

function triagePrompt(courseId: string, limit: string | undefined): string {
  return [
    `Triage the unanswered Ed threads of course ${courseId}.`,
    "",
    `1. Call list_threads with courseId=${courseId}, answered=false, sort="new"`
      + `, limit=${limit ?? "30"}, includeMeta=true. Mention any scan or result limit.`,
    "2. Call get_threads with view=triage in groups of up to 20 global IDs. Report failed IDs separately.",
    "3. Produce a Markdown table with one row per thread and these columns:",
    "   thread number, title, age (how long since createdAt), staff replied"
      + " (yes or no, from endorsement.hasStaffAnswer), suggested next step.",
    "",
    "Order the rows oldest first, keep each suggested next step to one short sentence,"
      + " and say so plainly if the scan is complete and nothing needs attention.",
  ].join("\n");
}

async function runTool(
  runtime: EdMcpRuntime,
  context: McpToolContext,
  mode: ToolMode,
  action: (client: EdClient) => Promise<unknown>
): Promise<ToolResult> {
  if (mode !== "read" && !runtime.canWrite(context)) {
    return jsonError("INSUFFICIENT_SCOPE", "Write access is required for this tool.");
  }
  if (mode === "post" && !(runtime.canPost ?? runtime.canWrite)(context)) {
    return jsonError(
      "INSUFFICIENT_SCOPE",
      "Posting is disabled; set EDSTEM_ALLOW_POSTING=1 for edstem-mcp."
    );
  }
  try {
    const client = await runtime.getClient(context);
    const result = await action(client);
    if (mode !== "read") {
      await runtime.onMutation?.(context, client);
    }
    return isToolResult(result) ? result : jsonResult(result);
  } catch (error) {
    const mapped = runtime.mapError?.(error, context);
    if (mapped) {
      return jsonError(mapped.type, mapped.message, mapped.extra);
    }
    if (error instanceof EdAuthExpiredError) {
      await runtime.onAuthExpired?.(context);
      return jsonError(
        "EDSTEM_REAUTH_REQUIRED",
        error.message,
        { ...runtime.authErrorExtra?.(context), code: "AUTH_EXPIRED", retryable: false }
      );
    }
    if (error instanceof EdInputError) {
      const guidance = error instanceof EdCourseNotFoundError
        ? { code: "COURSE_NOT_FOUND", suggestedTool: "list_courses" } : error.guidance;
      return jsonError("INVALID_ARGUMENT", error.message, guidance && { ...guidance, retryable: false });
    }
    if (error instanceof EdApiError) {
      const statusCode = error.statusCode;
      const retryable = mode === "read" && (error.kind === "network" || statusCode === 429 || statusCode >= 500);
      return jsonError("EDSTEM_API_ERROR", error.message, { statusCode, retryable,
        ...(statusCode === 429 && { code: "RATE_LIMITED" }) });
    }
    const message = error instanceof Error ? error.message : String(error);
    return jsonError("EDSTEM_UPSTREAM_ERROR", message);
  }
}

type ToolResult = {
  content: Array<
    | { text: string; type: "text" }
    | {
      description?: string;
      mimeType?: string;
      name: string;
      type: "resource_link";
      uri: string;
    }
  >;
  _meta?: Record<string, unknown>;
  isError?: boolean;
};

function jsonResult(payload: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

function jsonError(type: string, message: string, extra: Record<string, unknown> = {}): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: { ...extra, message, type } }) }],
    isError: true,
  };
}

function stripAvatar(record: unknown): unknown {
  if (!record || typeof record !== "object" || Array.isArray(record)) return record;
  const obj = record as Record<string, unknown>;
  if (!("avatar" in obj)) return obj;
  const { avatar: _avatar, ...rest } = obj;
  return rest;
}

function compactMcpPayload(
  operationName: string,
  input: Record<string, unknown>,
  payload: unknown
): unknown {
  if (operationName === "get_user" && payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    return "user" in record ? { ...record, user: stripAvatar(record.user) } : record;
  }
  if (THREAD_DETAIL_OPERATIONS.has(operationName) && payload && typeof payload === "object" && !Array.isArray(payload)) {
    const copy = { ...(payload as Record<string, unknown>) };
    if (copy.isStarred === false) delete copy.isStarred;
    if (copy.isWatched === false || copy.isWatched === null) delete copy.isWatched;
    if (copy.vote === 0) delete copy.vote;
    if (copy.users && typeof copy.users === "object" && !Array.isArray(copy.users)) {
      const compactedUsers: Record<string, unknown> = {};
      for (const [id, user] of Object.entries(copy.users as Record<string, unknown>)) {
        compactedUsers[id] = stripAvatar(user);
      }
      copy.users = compactedUsers;
    }
    return copy;
  }
  if (!input.fields && COURSE_LIST_OPERATIONS.has(operationName) && Array.isArray(payload)) {
    // When the caller already passed a numeric courseId, every row's courseId is redundant;
    // when they passed a unit code, keep resolved numeric courseId on row 0 and drop repeats.
    const dropAll = typeof input.courseId === "number";
    return payload.map((item, idx) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      if (!dropAll && idx === 0) return item;
      const obj = item as Record<string, unknown>;
      if (!("courseId" in obj)) return obj;
      const { courseId: _courseId, ...rest } = obj;
      return rest;
    });
  }
  return payload;
}

function fileLinksResult(files: LessonFile[]): ToolResult {
  // Omit url/mediaType/slideTitle from text JSON because every resource_link carries them verbatim.
  const compact = files.map((file) => {
    const entry: Record<string, unknown> = { filename: file.filename };
    if (file.slideId !== undefined) entry.slideId = file.slideId;
    if (file.slideIndex !== undefined) entry.slideIndex = file.slideIndex;
    if (file.source !== undefined) entry.source = file.source;
    if (file.threadId !== undefined) entry.threadId = file.threadId;
    if (file.commentId !== undefined) entry.commentId = file.commentId;
    return entry;
  });
  return {
    content: [
      { type: "text", text: JSON.stringify(compact) },
      ...files.map((file) => ({
        description: file.slideTitle ||
          (file.threadId ? `Thread ${file.threadId} file` : `Lesson ${file.lessonId} file`),
        ...(file.mediaType ? { mimeType: file.mediaType } : {}),
        name: file.filename,
        type: "resource_link" as const,
        uri: file.url,
      })),
    ],
  };
}

function isToolResult(value: unknown): value is ToolResult {
  return Boolean(value && typeof value === "object" && Array.isArray((value as ToolResult).content));
}
