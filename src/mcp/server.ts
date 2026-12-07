import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";

import { toolDefinition } from "@bunizao/cli-kit/operations";

import { EdApiError, EdAuthExpiredError, type EdClient } from "../ed/client.js";
import { COURSE_REFERENCE, ED_OPERATIONS, LESSON_ID, POSTING_OPERATIONS } from "../ed/catalog.js";
import type { LessonFile } from "../ed/models.js";
import { EdInputError } from "../ed/operations.js";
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
  days: z.number().int().min(1).max(60).optional().default(14).describe(
    "How many days back to look; defaults to 14."
  ),
});

const THREAD_ACTIVITY_SCHEMA = z.object({
  courseId: COURSE_REFERENCE,
  weeks: z.number().int().min(1).max(26).optional().default(12).describe(
    "How many weeks back to chart; defaults to 12."
  ),
});

const LESSON_PROGRESS_SCHEMA = z.object({ courseId: COURSE_REFERENCE });

const LESSON_GUIDE_SCHEMA = z.object({
  lessonId: LESSON_ID,
  quiz: z.array(z.object({
    answer: z.number().int().min(0).describe("Zero-based index of the correct option."),
    options: z.array(z.string().trim().min(1).max(200)).min(2).max(5).describe(
      "Two to five answer choices, shown in this order."
    ),
    question: z.string().trim().min(1).max(400).describe("The question, in one or two sentences."),
    section: z.number().int().min(0).describe("Zero-based index of the section this question tests."),
    why: z.string().trim().min(1).max(300).describe("One line on why the answer is right."),
  })).max(8).optional().default([]).describe(
    "Practice questions you wrote; never the lesson's own Ed quiz questions."
  ),
  sections: z.array(z.object({
    points: z.array(z.string().trim().min(1).max(300)).min(1).max(5).describe(
      "Two to four short key points, each a full sentence."
    ),
    title: z.string().trim().min(1).max(80).describe("Short section heading."),
  })).min(1).max(8).describe("The guide, in teaching order."),
});

export interface McpToolContext {
  http?: {
    authInfo?: AuthInfo;
  };
}

export interface EdMcpRuntime {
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
  /** Register the interactive show_* tools; defaults to true. */
  widgets?: boolean;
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

const cachedToolsListByWidgets = new Map<boolean, unknown>();

function memoizeToolsList(server: McpServer, widgets: boolean): void {
  const internal = server.server as unknown as {
    _requestHandlers?: Map<string, (...args: unknown[]) => unknown>;
  };
  const original = internal._requestHandlers?.get("tools/list");
  if (typeof original !== "function") return;
  internal._requestHandlers!.set("tools/list", (...args: unknown[]) => {
    const cached = cachedToolsListByWidgets.get(widgets);
    if (cached !== undefined) return cached;
    const result = original(...args);
    if (result && typeof (result as Promise<unknown>).then === "function") {
      return (result as Promise<unknown>).then((resolved) => {
        cachedToolsListByWidgets.set(widgets, resolved);
        return resolved;
      });
    }
    cachedToolsListByWidgets.set(widgets, result);
    return result;
  });
}

export function createEdMcpServer(runtime: EdMcpRuntime): McpServer {
  const widgets = runtime.widgets !== false;
  const server = new McpServer(
    { name: "edstem", version: VERSION },
    widgets ? { instructions: SERVER_INSTRUCTIONS } : {}
  );

  // Every data tool comes from the Operation catalog that edstem-cli/core publishes.
  for (const spec of OPERATION_SPECS) {
    const { config, isEmpty, isFileOp, mode, operation } = spec;
    const call = (input: Record<string, unknown>, extra: McpToolContext) => runTool(runtime, extra, mode, async (client) => {
      const result = await operation.run(client, input);
      if (typeof result === "string") return textResult(result);
      return isFileOp ? fileLinksResult(result as LessonFile[]) : result;
    });
    // A tool without arguments registers without a schema, so tools/list keeps its plain empty object.
    if (isEmpty) {
      server.registerTool(operation.name, config, (extra) => call({}, extra));
    } else {
      server.registerTool(operation.name, { ...config, inputSchema: operation.input }, (input, extra) => call(input, extra));
    }
  }

  server.registerPrompt(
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

  if (widgets) {
    registerWidgets(server, runtime);
  }

  memoizeToolsList(server, widgets);
  return server;
}

function registerWidgets(server: McpServer, runtime: EdMcpRuntime): void {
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
        content: { text: teachPrompt(courseId, lesson), type: "text" as const },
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

function teachPrompt(courseId: string, lesson: string): string {
  return [
    `Teach me "${lesson}" from course ${courseId}.`,
    "",
    `1. Call list_lessons with courseId=${courseId} and pick the lesson whose title or module best matches; ` +
      "if several match, prefer the unfinished one that opened first.",
    "2. Call read_lesson on it.",
    "3. Call show_lesson_guide with 3 to 6 sections of 2 to 4 short points in teaching order, and 3 to 6 " +
      "multiple-choice practice questions you wrote yourself, each tied to the section it tests.",
    "Never copy, answer or hint at the lesson's own Ed quiz questions; Ed marks them.",
    "Afterwards say one line and let me work through it.",
  ].join("\n");
}

function triagePrompt(courseId: string, limit: string | undefined): string {
  return [
    `Triage the unanswered Ed threads of course ${courseId}.`,
    "",
    `1. Call list_threads with courseId=${courseId}, answered=false, sort="new"`
      + `, limit=${limit ?? "30"}.`,
    "2. Call get_thread on every thread returned, using its id.",
    "3. Produce a Markdown table with one row per thread and these columns:",
    "   thread number, title, age (how long since createdAt), staff replied"
      + " (yes or no, from endorsement.hasStaffAnswer), suggested next step.",
    "",
    "Order the rows oldest first, keep each suggested next step to one short sentence,"
      + " and say so plainly if nothing needs attention.",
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
        runtime.authErrorExtra?.(context)
      );
    }
    if (error instanceof EdInputError) {
      return jsonError("INVALID_ARGUMENT", error.message);
    }
    if (error instanceof EdApiError) {
      return jsonError("EDSTEM_API_ERROR", error.message, { statusCode: error.statusCode });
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

function fileLinksResult(files: LessonFile[]): ToolResult {
  return {
    content: [
      { type: "text", text: JSON.stringify(files) },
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
