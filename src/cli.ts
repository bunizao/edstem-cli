import {
  CliError,
  banner,
  colorEnabled,
  confirm,
  createTheme,
  createProgram as createCliProgram,
  createUi,
  detectAudience,
  examples,
  formatFromArgv,
  helpSection,
  insertDefaultVerb,
  isInformationalExit,
  parseWithPrompts,
  render,
  reportError,
  resolveFormat,
  writeOutput,
  type ArgumentFiller,
  type FormatOptions,
  type NounSpec,
  type OutputFormat,
  type Theme,
  type Tone,
  type Ui,
} from "@bunizao/cli-kit";
import type { Command } from "commander";
import { readFile, stat } from "node:fs/promises";

import {
  defaultTokenFile,
  detectRegion,
  loadTokenWithSource,
  promptEdRegion,
  removeToken,
  saveToken,
  tokenPageHint,
  type LoadedToken,
} from "./auth.js";
import { EdCliError } from "./cli-error.js";
import { EDSTEM_TAGLINE, EDSTEM_WORDMARK, showWordmark } from "./wordmark.js";
import { commandsJson, mutating } from "./commands.js";
import { loadConfig } from "./config.js";
import type { LessonFile, UserWithCourses } from "./ed/models.js";
import { EdClient, type FetchLike, type ThreadAction } from "./ed/client.js";
import {
  assertCommentInThread,
  defaultReplyType,
  listCurrentActivity,
  listGrades,
  listLessons,
  listThreads,
  parseSinceValue,
  parseThreadReference,
  readLessons,
  resolveCourse,
  resolveCourseId,
  resolveThread,
  type ThreadListOptions,
} from "./ed/operations.js";
import {
  projectActivity,
  projectComment,
  projectCourse,
  projectIdentity,
  projectGrade,
  projectLessonDetail,
  projectLessonSummary,
  projectQuestion,
  projectQuestionResponse,
  projectSlide,
  projectThreadDetail,
  projectThreadSummary,
} from "./ed/projections.js";
import { normalizeEdError } from "./errors.js";
import { isMainModule } from "./main.js";
import { VERSION } from "./version.js";
import { ED_REGIONS, parseRegion, type EdRegion } from "./regions.js";

const SORT_OPTIONS = ["new", "old", "top", "hot"] as const;
const SLIDE_SECTIONS = ["slide", "questions", "responses", "quiz"] as const;
const FILE_TARGET_HELP =
  "Lesson ID, or a thread as thread:<id> or thread:<unit>#<number>";

export type FileTarget =
  | { kind: "lesson"; id: number }
  | { kind: "thread"; reference: string };
const THREAD_TYPES = ["question", "post"] as const;
const THREAD_ACTIONS: readonly ThreadAction[] = [
  "star", "unstar", "watch", "unwatch", "upvote", "unvote", "mark-read", "mark-unread",
];
const REPLY_TYPES = ["answer", "comment"] as const;

const NOUNS: readonly NounSpec[] = [
  {
    name: "units",
    aliases: ["courses", "projects"],
    verbs: ["list", "show"],
    defaultByArity: { 0: "list", 1: "show" },
  },
  {
    name: "threads",
    verbs: ["list", "search", "show", "read", "send", "export", ...THREAD_ACTIONS],
    defaultByArity: { 0: "list", 1: "list" },
    valueFlags: [
      "-n",
      "--limit",
      "--max",
      "-s",
      "--sort",
      "-c",
      "--category",
      "--subcategory",
      "-t",
      "--type",
      "--offset",
      "--since",
      "--title",
      "--body",
      "--body-file",
      "--comment",
      "--dest",
    ],
  },
  {
    name: "replies",
    verbs: ["send"],
    defaultByArity: {},
    valueFlags: ["--body", "--body-file", "--as", "--to"],
  },
  {
    name: "lessons",
    verbs: ["list", "show", "read", "mark-read"],
    defaultByArity: { 0: "list", 1: "list" },
    valueFlags: ["--module", "--type", "--state", "--status", "--delay"],
  },
  {
    name: "grades",
    verbs: ["list"],
    // A unit followed by query words; a longer query needs `list` typed explicitly.
    defaultByArity: Object.fromEntries(Array.from({ length: 33 }, (_, arity) => [arity, "list"])),
  },
  {
    name: "slides",
    verbs: ["show", "read", "submit"],
    defaultByArity: { 1: "show" },
    valueFlags: ["--section", "--question", "--choice"],
  },
  {
    name: "files",
    verbs: ["list", "get"],
    defaultByArity: { 1: "list" },
    valueFlags: ["--dest", "--slide"],
  },
];

// Grouped the way `gh` does: what a person reaches for daily, then the rest, then what only an agent runs.
const HELP_SECTIONS: Readonly<Record<string, readonly string[]>> = {
  "Core commands": ["threads", "replies", "lessons", "grades", "slides", "files", "units"],
  "Additional commands": ["user", "activity", "auth", "update"],
  "Agent commands": ["commands", "skills"],
};

export interface CliRuntime {
  createClient: () => Promise<EdClient>;
  createClientForToken: (token: string, region: EdRegion) => Promise<EdClient>;
  openTokenPage: (region: EdRegion) => Promise<void>;
  defaultFetchCount: () => Promise<number>;
  fetch?: FetchLike;
  interactive: boolean;
  isTTY: boolean;
  /** Optional cached token metadata from createClient to avoid double token-file reads. */
  loadedToken?: () => Promise<LoadedToken>;
  readStdinLine: () => Promise<string>;
  tokenFile: string;
  stateFile?: string;
  /** Terminal width tables have to fit into. A pty without a size reports 0. */
  columns?: number;
  writeStderr: (text: string) => void;
  writeOutput?: (text: string, output?: string) => Promise<void>;
  writeStdout: (text: string) => void;
}

interface GlobalOptions extends FormatOptions {
  color?: boolean;
  dryRun?: boolean;
  fresh?: boolean;
  output?: string;
  yes?: boolean;
}

export function createProgram(runtime?: CliRuntime, ui: Ui = createUi({ interactive: false })): Command {
  runtime ??= createDefaultRuntime(ui);
  // Plans go to stderr, so that stream decides whether the roles in them are painted.
  const theme = (): Theme => createTheme(colorEnabled(process.stderr) && program.opts().color !== false);
  const program = createCliProgram({
    name: "edstem",
    version: VERSION,
    description: EDSTEM_TAGLINE,
  });
  program.option("--fresh", "Bypass local caches and fetch fresh data from Ed.");
  banner(program, EDSTEM_WORDMARK);

  const auth = program.command("auth").description("Manage Ed authentication.");
  auth.command("login")
    .description("Verify an Ed token and save it for later commands.")
    .option("--token-stdin", "Read the token from the first line of stdin.")
    .option("--no-browser", "Print the token page link without opening a browser.")
    .addOption(program.createOption("--region <region>", "Ed region (detected from the token when omitted; skips detection).")
      .choices(Object.keys(ED_REGIONS)).argParser(parseRegion))
    .action(async (_options: unknown, command: Command) => {
      // Before the plan, so a --dry-run also shows what will shadow the saved credentials.
      warnAuthOverrides((message) => runtime.writeStderr(`${message}\n`));
      // Entering a token is already explicit, so only --dry-run short-circuits the login.
      const accepted = await confirm(
        { summary: `Verify an Ed token and save it to ${runtime.tokenFile}.` },
        {
          dryRun: Boolean(outputOptions(command).dryRun),
          interactive: runtime.interactive,
          yes: true,
        }
      );
      if (!accepted) return;

      const explicitRegion: EdRegion | undefined = command.opts().region ?? environmentRegion();
      const interactive = runtime.interactive && ui.interactive;
      const tokenStdin = Boolean(command.opts().tokenStdin);
      if (interactive && !tokenStdin && command.opts().browser !== false) {
        // The region is unknown until the token is pasted, so open the explicit one, else the default.
        await showTokenPage(ui, explicitRegion ?? "au", runtime.openTokenPage);
      }
      let token: string;
      let found: { region: EdRegion; user: UserWithCourses };
      if (interactive && !tokenStdin) {
        ({ token, ...found } = await promptVerifiedToken(ui, runtime.tokenFile, runtime.createClientForToken, explicitRegion));
      } else {
        token = tokenStdin
          ? (await runtime.readStdinLine()).trim()
          : await askForToken(ui, runtime.tokenFile, explicitRegion);
        if (!token) throw new CliError("auth", "No Ed token provided.");
        found = await identifyToken(token, runtime.createClientForToken, {
          explicit: explicitRegion,
          prompt: interactive ? () => promptEdRegion(ui) : undefined,
        });
      }
      const { region, user } = found;
      const identity = projectIdentity(user);
      await saveToken(token, runtime.tokenFile, region);
      const [{ clearDiskUserCache, defaultUserCacheFile }, { clearAllFlatFileCaches }] = await Promise.all([
        import("./user-cache.js"),
        import("./read-cache.js"),
      ]);
      await Promise.all([
        clearDiskUserCache(defaultUserCacheFile(runtime.tokenFile)),
        clearAllFlatFileCaches(),
      ]);
      await writeValue(runtime, command, {
        authenticated: true,
        region,
        user: identity.user,
        tokenFile: runtime.tokenFile,
      });
    });
  mutating(auth.command("logout")
    .description("Remove the saved Ed token file.")
    .action(mutationAction(runtime,
      () => ({ summary: `Remove the saved Ed token at ${runtime.tokenFile}.` }),
      async () => {
        const removed = await removeToken(runtime.tokenFile);
        const [{ clearDiskUserCache, defaultUserCacheFile }, { clearAllFlatFileCaches }] = await Promise.all([
          import("./user-cache.js"),
          import("./read-cache.js"),
        ]);
        await Promise.all([
          clearDiskUserCache(defaultUserCacheFile(runtime.tokenFile)),
          clearAllFlatFileCaches(),
        ]);
        return {
          removed,
          tokenFile: runtime.tokenFile,
          ...(process.env.EDSTEM_TOKEN?.trim() ? { environment: true } : {}),
        };
      }
    )));
  auth.command("status")
    .description("Verify the configured Ed token.")
    .action(outputAction(runtime, async (client) => {
      // Always verify live against Ed, and reuse already-loaded token metadata when available.
      const identity = projectIdentity(await client.fetchUser({ fresh: true }));
      const { source, tokenFile, region, regionSource } = runtime.loadedToken
        ? await runtime.loadedToken()
        : await loadTokenWithSource({ tokenFile: runtime.tokenFile });
      return { authenticated: true, source, tokenFile, region, regionSource, user: identity.user };
    }));

  program.command("user")
    .description("Show the current Ed identity and enrolled units.")
    .action(outputAction(runtime, async (client) => {
      const identity = projectIdentity(await client.fetchUser({ fresh: true }));
      return { ...(identity.user as Record<string, unknown>), units: identity.courses };
    }));

  const units = program.command("units")
    .aliases(["courses", "projects"])
    .description("List or show enrolled units.");
  units.command("list")
    .description("List enrolled units.")
    .option("--archived", "Include archived units.")
    .action(outputAction(runtime, async (client, command) => {
      const { courses } = await client.fetchUser({ fresh: true });
      const includeArchived = Boolean(command.opts().archived);
      return courses
        .filter((course) => includeArchived || course.status.toLowerCase() !== "archived")
        .map(projectCourse);
    }));
  units.command("show")
    .description("Show one enrolled unit.")
    .argument("<unit>", "Unit ID or code", unitIdentifier)
    .action(outputAction(runtime, async (client, _command, unit: string) =>
      projectCourse(await resolveCourse(client, unit))
    ));

  const threads = program.command("threads")
    .description("List, search, show, or read Ed threads.");
  withThreadFilters(
    threads.command("list")
      .description("List threads in a unit.")
      .argument("<unit>", "Unit ID or code", unitIdentifier)
  ).action(async (unit: string, _options: unknown, command: Command) => {
    assertThreadFilterCombination(command.opts());
    const started = new Date();
    const client = await runtime.createClient();
    const options = await threadListOptions(runtime, command, unit, client, started);
    let incomplete = false;
    const listed = await listThreads(client, { ...options, onIncomplete: () => { incomplete = true; } });
    await writeValue(runtime, command, listed.map((thread) => projectThreadSummary(thread)));
    if (command.opts().since !== "last") return;
    if (listed.length >= options.limit || incomplete) {
      runtime.writeStderr("Thread cursor unchanged: results reached --limit or the page cap; increase --limit to retrieve the remaining threads.\n");
      return;
    }
    if (shouldAdvanceCursor(command)) {
      const { defaultStateFile, saveThreadCursor } = await import("./state.js");
      await saveThreadCursor(Number(options.courseId), started, runtime.stateFile ?? defaultStateFile());
    }
  });
  withThreadFilters(
    threads.command("search")
      .description("Search threads in a unit by words in the title and body.").summary("Search threads in a unit")
      .argument("<unit>", "Unit ID or code", unitIdentifier)
      .argument("<query...>", "Words that must all appear in the title or body")
  ).action(async (unit: string, query: string[], _options: unknown, command: Command) => {
    assertThreadFilterCombination(command.opts());
    const client = await runtime.createClient();
    const result = (await listThreads(client, {
      ...await threadListOptions(runtime, command, unit, client),
      query: query.join(" "),
    })).map((thread) => projectThreadSummary(thread));
    await writeValue(runtime, command, result);
  });
  withThreadFilters(threads.command("export")
    .description("Export a unit's forum and attachments to a local Markdown archive.")
    .argument("<unit>", "Unit ID or code", unitIdentifier)
    .requiredOption("--dest <directory>", "Archive directory.")
    .option("--no-files", "Keep remote attachment links without downloading.")
    .option("--force", "Rewrite completed thread files.")
  ).action(async (unit: string, _options: unknown, command: Command) => {
    const options = command.opts();
    assertThreadFilterCombination(options);
    await assertValidDestinationDirectory(options.dest);
    const client = await runtime.createClient();
    const filters = await threadListOptions(runtime, command, unit, client);
    const { exportThreads } = await import("./export.js");
    const useSpinner = ui.interactive && runtime.isTTY;
    const spin = useSpinner ? ui.spinner() : undefined;
    spin?.start(`Exporting forum threads for unit ${filters.courseId}...`);
    try {
      const result = await exportThreads(client, {
        ...filters,
        courseId: Number(filters.courseId),
        limit: options.limit ?? options.max,
        destination: options.dest,
        files: options.files,
        force: options.force,
        progress: useSpinner ? () => {} : runtime.writeStderr,
        onProgress: spin
          ? ({ exported, skipped, files: fileCount, current }) => {
              const tail = current !== undefined ? ` (#${current})` : "";
              spin.message(`Exported ${exported} threads, ${skipped} skipped, ${fileCount} files${tail}`);
            }
          : undefined,
      });
      spin?.stop(`Exported ${result.threads} threads (${result.skipped} skipped, ${result.files} files)`);
      await writeValue(runtime, command, result);
    } catch (error) {
      spin?.error("Forum export failed.");
      throw error;
    }
  });
  threads.command("show")
    .description("Show a thread by ID or unit ID/code plus #number.").summary("Show a thread")
    .argument("<reference>", "Thread ID or unit ID/code plus #number")
    .option("--include-html", "Include Ed XML content.")
    .action(async (reference: string, _options: unknown, command: Command) => {
      parseThreadReference(reference);
      const client = await runtime.createClient();
      const thread = await resolveThread(client, reference);
      await writeValue(runtime, command, projectThreadDetail(thread, { includeHtml: command.opts().includeHtml }));
    });
  threads.command("read")
    .description("Read a thread body as Markdown.")
    .argument("<reference>", "Thread ID or unit ID/code plus #number")
    .action(async (reference: string, _options: unknown, command: Command) => {
      parseThreadReference(reference);
      const client = await runtime.createClient();
      const [{ threadToMarkdown }, thread] = await Promise.all([
        import("./markdown.js"),
        resolveThread(client, reference),
      ]);
      await writeText(runtime, threadToMarkdown(thread), outputOptions(command).output);
    });

  for (const action of THREAD_ACTIONS) {
    const command = threads.command(action)
      .description(`${action} a thread${action === "mark-read" ? " or every thread in a unit" : ""}.`)
      .argument("<reference>", "Thread ID or UNIT#number; use UNIT with mark-read --all");
    if (action === "upvote" || action === "unvote") {
      command.option("--comment <id>", "Vote on a comment belonging to the thread.", positiveInteger("--comment"));
    }
    if (action === "mark-read") {
      command.option("--all", "Mark every thread in the unit as read.");
    }
    mutating(command.action(mutationAction(runtime,
      async (command, reference: string) => {
        if (command.opts().all && reference.includes("#")) {
          throw new CliError("usage", "--all requires a unit, not a thread reference.");
        }
        if (action === "mark-read" && !command.opts().all && !reference.includes("#") && !/^\d+$/.test(reference)) {
          throw new CliError("usage", "Marking a unit as read requires --all; use UNIT#number for one thread.");
        }
        if (!command.opts().all) {
          parseThreadReference(reference);
        }
        const client = await runtime.createClient();
        if (command.opts().all) {
          const courseId = await resolveCourseId(client, reference, { fresh: true });
          return { client, courseId, summary: `Mark ALL threads as read in unit ${reference}.` };
        }
        const thread = await resolveThread(client, reference, { fresh: true });
        const commentId = command.opts().comment as number | undefined;
        const comment = commentId === undefined ? undefined : assertCommentInThread(thread, commentId);
        const state = comment ?? thread;
        const unchanged = action === "star" ? thread.isStarred
          : action === "unstar" ? !thread.isStarred
          : action === "watch" ? thread.isWatched === true
          : action === "unwatch" ? thread.isWatched === false
          : action === "upvote" ? state.vote === 1
          : action === "unvote" ? state.vote === 0
          : action === "mark-read" ? thread.isSeen : !thread.isSeen;
        const target = commentId === undefined ? `thread ${thread.id}` : `comment ${commentId} on thread ${thread.id}`;
        return {
          client, thread, commentId, unchanged,
          summary: unchanged ? `${target} is already in the requested state (${action}).` : `${action} ${target}.`,
        };
      },
      async (command, plan) => {
        if (outputOptions(command).yes) runtime.writeStderr(`${plan.summary}\n`);
        if (plan.courseId !== undefined) {
          await plan.client.markAllThreadsRead(plan.courseId);
          return { action, courseId: plan.courseId, changed: true };
        }
        const thread = plan.thread!;
        if (!plan.unchanged) {
          await plan.client.threadAction(thread.id, action, { commentId: plan.commentId });
        }
        return { action, threadId: thread.id, ...(plan.commentId === undefined ? {} : { commentId: plan.commentId }), changed: !plan.unchanged };
      }
    )));
  }

  mutating(threads.command("send")
    .description("Post a new thread in a unit.")
    .argument("<unit>", "Unit ID or code", unitIdentifier)
    .requiredOption("--title <title>", "Thread title.")
    .option("--body <markdown>", "Thread body as Markdown.")
    .option("--body-file <path>", "Read the Markdown body from a file, or - for stdin.")
    .addOption(program.createOption("--type <type>", "Thread type.")
      .choices([...THREAD_TYPES]).default("question"))
    .option("-c, --category <category>", "Ed category for the thread.")
    .option("--private", "Post privately to staff.")
    .option("--anonymous", "Post anonymously.")
    .action(mutationAction(runtime,
      async (command, unit: string) => {
        const options = command.opts();
        const [{ markdownToEdDocument }, body] = await Promise.all([
          import("./ed/document.js"),
          readMarkdownBody(options, ui),
        ]);
        const document = markdownToEdDocument(body);
        return {
          details: document,
          document,
          summary: `Post a ${options.type} ${theme().subject(JSON.stringify(options.title))} in unit ${theme().target(unit)}.`,
        };
      },
      async (command, plan, unit: string) => {
        const client = await runtime.createClient();
        const options = command.opts();
        const courseId = await resolveCourseId(client, unit, { fresh: true });
        return projectThreadDetail(await client.createThread(courseId, {
          anonymous: Boolean(options.anonymous),
          category: options.category,
          content: plan.document,
          private: Boolean(options.private),
          title: options.title,
          type: options.type,
        }));
      }
    )));

  const replies = program.command("replies").description("Post replies to Ed threads.");
  mutating(replies.command("send")
    .description("Post a reply to a thread or to one of its comments.")
    .argument("<reference>", "Thread ID or unit ID/code plus #number")
    .option("--body <markdown>", "Reply body as Markdown.")
    .option("--body-file <path>", "Read the Markdown body from a file, or - for stdin.")
    .addOption(program.createOption(
      "--as <kind>",
      "Reply kind; defaults to answer on question threads and comment elsewhere."
    ).choices([...REPLY_TYPES]))
    .option(
      "--to <commentId>",
      "Reply to one comment of the thread instead of the thread itself.",
      positiveInteger("--to")
    )
    .option("--private", "Post privately to staff.")
    .option("--anonymous", "Post anonymously.")
    .action(mutationAction(runtime,
      async (command, reference: string) => {
        const parsedRef = parseThreadReference(reference);
        const options = command.opts();
        const [{ markdownToEdDocument }, body] = await Promise.all([
          import("./ed/document.js"),
          readMarkdownBody(options, ui),
        ]);
        const document = markdownToEdDocument(body);
        // Skip pre-flight fetchThread when thread ID is numeric, --as is explicit, and --to is omitted.
        if (parsedRef.kind === "id" && options.as !== undefined && options.to === undefined) {
          const type = options.as as "answer" | "comment";
          return {
            details: document,
            document,
            summary: `Post a ${type} on thread ${theme().target(String(parsedRef.threadId))}.`,
            threadId: parsedRef.threadId,
            type,
          };
        }
        const thread = await resolveThread(await runtime.createClient(), reference, { fresh: true });
        if (options.to !== undefined) {
          assertCommentInThread(thread, options.to);
        }
        const type = options.as ?? defaultReplyType(thread.type);
        return {
          details: document,
          document,
          summary: options.to === undefined
            ? `Post a ${type} on thread ${theme().target(String(thread.id))}.`
            : `Post a ${type} under comment ${theme().subject(String(options.to))} on thread ${theme().target(String(thread.id))}.`,
          threadId: thread.id,
          type,
        };
      },
      async (command, plan) => {
        const client = await runtime.createClient();
        const options = command.opts();
        const input = {
          anonymous: Boolean(options.anonymous),
          content: plan.document,
          private: Boolean(options.private),
          type: plan.type,
        };
        const comment = options.to === undefined
          ? await client.createThreadReply(plan.threadId, input)
          : await client.createCommentReply(options.to, input);
        return { ...projectComment(comment), threadId: plan.threadId };
      }
    )));

  const lessons = program.command("lessons").description("List, show, read, or mark lessons as read.");
  lessons.command("list")
    .description("List lessons in a unit.")
    .argument("<unit>", "Unit ID or code", unitIdentifier)
    .option("--module <module>", "Module ID or name text; use all to disable.")
    .option("--type <type>", "Exact lesson type, such as general; use all to disable.")
    .option("--state <state>", "Exact state, such as active or scheduled; use all to disable.")
    .option("--status <status>", "Progress: unattempted, attempted, completed, or all.")
    .action(outputAction(runtime, async (client, command, unit: string) => {
      const options = command.opts();
      return (await listLessons(client, unit, {
        lessonType: options.type,
        module: options.module,
        state: options.state,
        status: options.status,
      })).map((lesson) => projectLessonSummary(lesson));
    }));
  lessons.command("show")
    .description("Show one lesson and its slides.")
    .argument("<lesson>", "Lesson ID", positiveInteger("<lesson>"))
    .option("--no-content", "Omit slide bodies for compact slide-ID discovery.")
    .action(outputAction(runtime, async (client, command, lesson: number) =>
      projectLessonDetail(await client.fetchLesson(lesson), {
        includeContent: command.opts().content !== false,
      })
    ));
  lessons.command("read")
    .description("Read a lesson and its slides as Markdown.")
    .argument("<lesson>", "Lesson ID", positiveInteger("<lesson>"))
    .option("--outline", "Print lesson outline and slide index without slide bodies.")
    .option("--from-slide <index>", "First 1-based slide index to include.", positiveInteger("--from-slide"))
    .option("--to-slide <index>", "Last 1-based slide index to include.", positiveInteger("--to-slide"))
    .action(textAction(runtime, async (client, command, lesson: number) => {
      const options = command.opts();
      const { lessonToMarkdown, validateSlideRange } = await import("./markdown.js");
      validateSlideRange({ fromSlide: options.fromSlide, toSlide: options.toSlide });
      const data = await client.fetchLesson(lesson);
      return lessonToMarkdown(data, {
        fromSlide: options.fromSlide,
        outline: Boolean(options.outline),
        toSlide: options.toSlide,
      });
    }));
  mutating(lessons.command("mark-read")
    .description("Mark matching lessons and slides as read.")
    .argument("<unit>", "Unit ID or code", unitIdentifier)
    .argument("[queries...]", "Words required in lesson or module names")
    .option("--all", "Mark every lesson in the unit; required when no queries are given")
    .option("--delay <seconds>", "Delay between slide updates", nonNegativeNumber("--delay"), 0)
    .action(mutationAction(runtime,
      (command, unit: string, queries: string[]) => {
        const selected = queries.filter((query) => query.trim());
        if (selected.length === 0 && !command.opts().all) {
          throw new CliError("usage", "Provide at least one query or pass --all.");
        }
        return {
          summary: selected.length
            ? `Mark lessons as read in unit ${unit} matching: ${selected.join(", ")}.`
            : `Mark ALL lessons as read in unit ${unit}.`,
        };
      },
      async (command, _plan, unit: string, queries: string[]) => {
        const client = await runtime.createClient();
        await client.invalidateCache(["lessons", "lesson"]);
        const results = await readLessons(client, unit, queries, {
          all: Boolean(command.opts().all),
          delaySeconds: command.opts().delay,
        });
        await client.invalidateCache(["lessons", "lesson"]);
        return results;
      }
    )));

  const grades = program.command("grades").description("List your own grades.");
  grades.command("list")
    .description("List your own final-submission grades in a unit; max is the sum of Ed's slide totals. Read-only.")
    .argument("<unit>", "Unit ID or code", unitIdentifier)
    .argument("[queries...]", "Words required in lesson or module names")
    .action(outputAction(runtime, async (client, _command, unit: string, queries: string[]) =>
      (await listGrades(client, unit, queries)).map(projectGrade)
    ));

  const slides = program.command("slides").description("Show, read, or submit lesson slides.");
  slides.command("show")
    .description("Show slide content, questions, responses, or quiz context.")
    .argument("<slide>", "Slide ID", positiveInteger("<slide>"))
    .addOption(program.createOption("--section <section>", "Slide section").choices([...SLIDE_SECTIONS]).default("slide"))
    .action(outputAction(runtime, async (client, command, slide: number) => {
      const section = command.opts().section as typeof SLIDE_SECTIONS[number];
      if (section === "questions" || section === "quiz") {
        return (await client.fetchSlideQuestions(slide)).map(projectQuestion);
      }
      if (section === "responses") {
        return (await client.fetchSlideQuestionResponses(slide)).map(projectQuestionResponse);
      }
      return projectSlide(await client.fetchSlide(slide));
    }));
  slides.command("read")
    .description("Read one slide as Markdown.")
    .argument("<slide>", "Slide ID", positiveInteger("<slide>"))
    .action(textAction(runtime, async (client, _command, slide: number) => {
      const [{ slideToMarkdown }, data] = await Promise.all([
        import("./markdown.js"),
        client.fetchSlide(slide),
      ]);
      return slideToMarkdown(data);
    }));
  mutating(slides.command("submit")
    .description("Save one answer or submit all saved answers for a slide.")
    .argument("<slide>", "Slide ID", positiveInteger("<slide>"))
    .option("--question <question>", "Question ID to answer", positiveInteger("--question"))
    .option("--choice <number>", "One-based choice; repeat for multi-select", collectPositiveInteger("--choice"), [])
    .option("--amend", "Amend an existing response.")
    .action(mutationAction(runtime,
      (command, slide: number) => {
        const options = command.opts();
        if (options.choice.length > 0 && options.question === undefined) {
          throw new CliError("usage", "--choice requires --question.");
        }
        if (options.amend && options.question === undefined) {
          throw new CliError("usage", "--amend requires --question.");
        }
        if (options.question !== undefined && options.choice.length === 0) {
          throw new CliError("usage", "--question requires at least one --choice.");
        }
        return {
          summary: options.question
            ? `Save an answer for question ${options.question} on slide ${slide}.`
            : `Submit all saved answers for slide ${slide}.`,
        };
      },
      async (command, _plan, slide: number) => {
        const options = command.opts();
        const client = await runtime.createClient();
        if (options.question !== undefined) {
          await assertChoicesFit(client, slide, options.question, options.choice);
          return client.submitSlideAnswer(
            options.question,
            options.choice.map((choice: number) => choice - 1),
            { amend: options.amend }
          );
        }
        return client.submitSlide(slide);
      }
    )));

  const files = program.command("files")
    .description("List or download Ed-hosted lesson and thread files.");
  files.command("list")
    .description("List Ed-hosted downloadable files in one lesson or thread.")
    .argument("<target>", FILE_TARGET_HELP, parseFileTarget)
    .action(async (target: FileTarget, _options: unknown, command: Command) => {
      if (target.kind === "thread") {
        parseThreadReference(target.reference);
      }
      const [client, filesModule] = await Promise.all([
        runtime.createClient(),
        import("./ed/files.js"),
      ]);
      const result = target.kind === "lesson"
        ? filesModule.listLessonFiles(await client.fetchLesson(target.id))
        : filesModule.listThreadFiles(await resolveThread(client, target.reference));
      await writeValue(runtime, command, result);
    });
  files.command("get")
    .description("Download Ed-hosted files from one lesson or thread.")
    .argument("<target>", FILE_TARGET_HELP, parseFileTarget)
    .option("--dest <directory>", "Destination directory", ".")
    .option("--slide <slide>", "Download only one slide file", positiveInteger("--slide"))
    .option("--force", "Replace existing files.")
    .action(async (target: FileTarget, _options: unknown, command: Command) => {
      const options = command.opts();
      // Fail fast on invalid flag combinations and bad destination paths before auth/network calls.
      if (target.kind === "thread") {
        if (options.slide !== undefined) {
          throw new CliError("usage", "--slide only applies to lesson targets.");
        }
        parseThreadReference(target.reference);
      }
      await assertValidDestinationDirectory(options.dest);

      const [client, filesModule, downloadModule] = await Promise.all([
        runtime.createClient(),
        import("./ed/files.js"),
        import("./download.js"),
      ]);

      const download = async (selected: LessonFile[]) => {
        const useSpinner = ui.interactive && runtime.isTTY && selected.length > 1;
        const spin = useSpinner ? ui.spinner() : undefined;
        spin?.start(`Downloading ${selected.length} files...`);
        try {
          const downloaded = await downloadModule.downloadLessonFiles(client, selected, {
            destination: options.dest,
            force: options.force,
            onProgress: spin
              ? (done, total, filename) => spin.message(`Downloaded ${done}/${total} (${filename})`)
              : undefined,
          });
          spin?.stop(`Downloaded ${downloaded.length} files`);
          return downloaded;
        } catch (error) {
          spin?.error("File download failed.");
          throw error;
        }
      };

      if (target.kind === "thread") {
        const thread = await resolveThread(client, target.reference);
        await writeValue(runtime, command, {
          threadId: thread.id,
          downloads: await download(filesModule.listThreadFiles(thread)),
        });
        return;
      }

      const lessonId = target.id;
      const available = filesModule.listLessonFiles(await client.fetchLesson(lessonId));
      const selected = options.slide === undefined
        ? available
        : available.filter((file) => file.slideId === options.slide);
      if (options.slide !== undefined && selected.length === 0) {
        throw new CliError(
          "not_found",
          `No downloadable file was found for slide ${options.slide} in lesson ${lessonId}.`
        );
      }
      await writeValue(runtime, command, { lessonId, downloads: await download(selected) });
    });

  program.command("activity")
    .description("List current-user activity.")
    .argument("[unit]", "Unit ID or code", unitIdentifier)
    .option("-n, --limit <count>", "Maximum activity items", positiveInteger("--limit"))
    .addOption(maxAlias(program))
    .option("-f, --filter <type>", "Activity type", "all")
    .action(outputAction(runtime, async (client, command, unit?: string) => {
      const limit = command.opts().limit ?? command.opts().max ?? await runtime.defaultFetchCount();
      return projectActivity(await listCurrentActivity(client, {
        courseId: unit,
        filterType: command.opts().filter,
        limit,
      }));
    }));

  mutating(program.command("update")
    .description("Report or install the latest edstem-cli release.")
    .option("--check", "Only report the latest release.")
    .action(async (_options: unknown, command: Command) => {
      const { applyUpdate, checkForUpdate } = await import("./update.js");
      // The plan summary needs the registry result, so fetch it once and close over it.
      const info = await checkForUpdate(runtime.fetch);
      if (command.opts().check || !info.updateAvailable) {
        await writeValue(runtime, command, info);
        return;
      }
      await mutationAction(runtime,
        () => ({
          summary: `Upgrade edstem-cli from ${info.currentVersion} to ${info.latestVersion} ` +
            `with \`${info.upgradeCommand}\`.`,
        }),
        async () => ({ ...info, ranCommand: applyUpdate() })
      )(command);
    }));

  program.command("commands")
    .description("Describe the complete command tree.")
    .action(async (_options: unknown, command: Command) => {
      await writeValue(runtime, command, commandsJson(program));
    });

  program.command("skills")
    .description("Generate the agent skill.")
    .command("generate")
    .description("Regenerate SKILL.md from command metadata.")
    .action(async (_options: unknown, command: Command) => {
      const { writeGeneratedSkill } = await import("./skills.js");
      writeGeneratedSkill(program);
      await writeValue(runtime, command, { generated: "SKILL.md" });
    });

  for (const [title, names] of Object.entries(HELP_SECTIONS)) {
    // Placed in the order the list names them: that order is the help page.
    for (const name of names) for (const command of program.commands) if (command.name() === name) helpSection(command, title);
  }
  examples(program, [
    "edstem threads UNIT  # latest threads in a unit",
    "edstem threads read UNIT#42",
    "edstem threads send UNIT --title \"Week 3 question\"  # asks for the body in $EDITOR",
  ]);
  return program as Command;
}

function assertThreadFilterCombination(options: { answered?: boolean; unanswered?: boolean }): void {
  if (options.answered && options.unanswered) {
    throw new CliError("usage", "Use only one of --answered or --unanswered.");
  }
}

async function assertValidDestinationDirectory(destination: unknown): Promise<void> {
  if (typeof destination !== "string" || !destination.trim()) {
    throw new CliError("usage", "--dest must be a non-empty directory path.");
  }
  try {
    const info = await stat(destination);
    if (!info.isDirectory()) {
      throw new CliError("usage", `Destination path is not a directory: ${destination}.`);
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

function isAuthError(error: unknown): boolean {
  return (error instanceof CliError || error instanceof EdCliError) && error.code === "auth";
}

// Where a token comes from and where it goes, then the token itself, echoed as dots.
async function askForToken(ui: Ui, tokenFile: string, region?: EdRegion): Promise<string> {
  ui.note(`Ed needs a personal API token.\nCreate one at ${tokenPageHint(region)} and paste it below.\nIt is saved to ${tokenFile}.`, "Ed token");
  return (await ui.password("Ed API token")).trim();
}

async function showTokenPage(ui: Ui, region: EdRegion, open: CliRuntime["openTokenPage"]): Promise<void> {
  try {
    await open(region);
    ui.info("Requested the API token page in your default browser. Use the profile where you already sign in to Ed.");
  } catch {
    ui.warn(`Could not open a browser. Open ${ED_REGIONS[region].tokenUrl} in the browser profile where you use Ed.`);
  }
}

function environmentRegion(): EdRegion | undefined {
  const value = process.env.EDSTEM_REGION?.trim();
  return value ? parseRegion(value) : undefined;
}

// Region precedence: an explicit one (--region, EDSTEM_REGION), then detection, then `prompt`.
// Without a prompt, an inconclusive detection is an error that names the way out.
async function identifyToken(
  token: string,
  createClient: CliRuntime["createClientForToken"],
  options: { explicit?: EdRegion; prompt?: () => Promise<EdRegion> }
): Promise<{ region: EdRegion; user: UserWithCourses }> {
  let region = options.explicit;
  if (!region) {
    const found = await detectRegion(token, createClient);
    if (found !== "undetected") return found;
    if (!options.prompt) {
      throw new CliError(
        "auth",
        "Ed did not accept this token in exactly one region (none accepted it, or several did). Check the token and pass --region au, us, or eu."
      );
    }
    region = await options.prompt();
  }
  return { region, user: await (await createClient(token, region)).fetchUser() };
}

function warnAuthOverrides(warn: (message: string) => void): void {
  if (process.env.EDSTEM_TOKEN?.trim()) {
    warn("EDSTEM_TOKEN is set and takes precedence over the saved token for later commands. Unset it to use the saved token.");
  }
  if (process.env.EDSTEM_REGION?.trim()) {
    warn("EDSTEM_REGION is set and overrides the saved region for later commands. Unset it to use the saved region.");
  }
  if (process.env.EDSTEM_BASE_URL?.trim()) {
    warn("EDSTEM_BASE_URL is set and overrides the API endpoint for verification and later commands, so region detection cannot tell regions apart.");
  }
}

// Asks for a token and checks it with Ed until it works. After a failure the person chooses what to change,
// so nothing is lost to one typo: only a failed token or a wrong region is ever re-asked.
async function promptVerifiedToken(
  ui: Ui,
  tokenFile: string,
  verify: CliRuntime["createClientForToken"],
  explicit?: EdRegion
): Promise<{ token: string; region: EdRegion; user: UserWithCourses }> {
  let token = "";
  let region = explicit;
  for (;;) {
    if (!token) {
      token = await askForToken(ui, tokenFile, explicit);
      if (!token) {
        ui.warn("Nothing was pasted.");
        continue;
      }
    }
    if (!region) {
      const finding = ui.spinner();
      finding.start("Finding your Ed region");
      const found = await detectRegion(token, verify);
      if (found !== "undetected") {
        finding.stop(`Signed in as ${found.user.user.name}`);
        return { token, ...found };
      }
      finding.stop("Could not tell which Ed region that token belongs to");
      region = await promptEdRegion(ui);
    }
    const checking = ui.spinner();
    checking.start(`Checking the token with Ed (${region.toUpperCase()})`);
    try {
      const user = await (await verify(token, region)).fetchUser();
      checking.stop(`Signed in as ${user.user.name}`);
      return { token, region, user };
    } catch (error) {
      const failure = normalizeEdError(error);
      if (failure.code !== "auth" && failure.code !== "network" && failure.code !== "upstream") {
        checking.error("Could not verify the token.");
        throw error;
      }
      checking.error(failure.code === "auth"
        ? `Ed did not accept this token in ${region.toUpperCase()}. Check the token and region.`
        : failure.code === "network"
          ? "Could not reach Ed. Check your connection; the token has not been rejected."
          : "Ed could not complete verification. The token has not been verified.");
      const action = await ui.select("What would you like to do?", [
        ...(failure.code === "auth" ? [] : [{ value: "retry", label: "Retry with the same token" }]),
        { value: "token", label: "Enter a different token" },
        { value: "region", label: "Choose another region" },
        { value: "cancel", label: "Cancel login" },
      ]);
      if (action === "cancel") throw new CliError("cancelled", "Login cancelled.");
      if (action === "token") {
        token = "";
        region = explicit;
      }
      // The token is fine, only the region was wrong, so keep it.
      if (action === "region") region = await promptEdRegion(ui);
    }
  }
}

// First run on this machine: the wordmark, the token, and a check with Ed before anything is saved.
export async function onboardToken(
  ui: Ui,
  tokenFile: string,
  verify: CliRuntime["createClientForToken"],
  open: CliRuntime["openTokenPage"]
): Promise<void> {
  showWordmark(ui);
  warnAuthOverrides((message) => ui.warn(message));
  const explicit = environmentRegion();
  await showTokenPage(ui, explicit ?? "au", open);
  const { token, region } = await promptVerifiedToken(ui, tokenFile, verify, explicit);
  await saveToken(token, tokenFile, region);
}

export function hasSinceLastFlag(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") break;
    if (arg === "--since") {
      if (argv[i + 1]?.trim().toLowerCase() === "last") return true;
      i += 1;
      continue;
    }
    if (arg.startsWith("--since=") && arg.slice("--since=".length).trim().toLowerCase() === "last") {
      return true;
    }
  }
  return false;
}

function createDefaultRuntime(ui: Ui, argv = process.argv): CliRuntime {
  const tokenFile = defaultTokenFile();
  let client: Promise<EdClient> | undefined;
  let loadedTokenPromise: Promise<LoadedToken> | undefined;
  const openTokenPageLazy = async (region: EdRegion): Promise<void> => {
    const { openTokenPage } = await import("./browser.js");
    return openTokenPage(region);
  };
  const createClientForToken = async (token: string, region: EdRegion): Promise<EdClient> =>
    // Probes are one-shot checks: no retry backoff, and a hung region must not stall login.
    new EdClient({ apiBaseUrl: (await loadConfig(undefined, region)).apiBaseUrl, maxRetries: 0, timeoutMs: 10_000, token });
  const loadCredentials = (): Promise<LoadedToken> => {
    loadedTokenPromise ??= loadTokenWithSource({ tokenFile }).catch(async (error: unknown) => {
      if (!ui.interactive || !isAuthError(error)) {
        loadedTokenPromise = undefined;
        throw error;
      }
      await onboardToken(ui, tokenFile, createClientForToken, openTokenPageLazy);
      return loadTokenWithSource({ tokenFile });
    });
    return loadedTokenPromise;
  };
  const freshFlag = argv.includes("--fresh");
  const disableDiskCache = process.env.EDSTEM_NO_CACHE === "1";
  const isSinceLast = hasSinceLastFlag(argv);
  const bypassThreadReads = argv.includes("export") || isSinceLast;

  return {
    createClient: () => {
      client ??= (async () => {
        // A person with no token is walked through getting one; a pipe or an agent gets the auth error.
        const { token, region } = await loadCredentials();
        const config = await loadConfig(undefined, region);
        const [
          { defaultUserCacheFile, readDiskUserCache, writeDiskUserCache },
          { createFlatFileReadCache },
        ] = await Promise.all([
          import("./user-cache.js"),
          import("./read-cache.js"),
        ]);
        const cacheFile = defaultUserCacheFile(tokenFile);
        // --fresh bypasses cached reads while still refreshing disk entries on write.
        // EDSTEM_NO_CACHE=1 disables disk reads and cache fills, but keeps write invalidation active
        // so opt-out mutations still clear previously cached disk entries.
        const initialUser = (freshFlag || disableDiskCache)
          ? undefined
          : await readDiskUserCache(cacheFile, config.apiBaseUrl, token);
        const onUserFetched = disableDiskCache
          ? undefined
          : (data: UserWithCourses) => writeDiskUserCache(cacheFile, config.apiBaseUrl, token, data);
        const readCache = createFlatFileReadCache(config.apiBaseUrl, token, {
          bypassReadKinds: bypassThreadReads ? ["threads", "thread"] : undefined,
          readOnlyBypass: freshFlag || disableDiskCache,
          writeDisabled: disableDiskCache,
        });

        return new EdClient({
          apiBaseUrl: config.apiBaseUrl,
          initialUser,
          maxRetries: config.maxRetries,
          onUserFetched,
          readCache,
          readCacheTtls: {
            attempts: 5 * 60 * 1000,
            lesson: 5 * 60 * 1000,
            lessons: 5 * 60 * 1000,
            marking: 5 * 60 * 1000,
            thread: 2 * 60 * 1000,
            threads: 2 * 60 * 1000,
            user: 5 * 60 * 1000,
          },
          retryBaseDelayMs: config.retryBaseDelayMs,
          token,
          // --verbose is the flag you reach for when a command feels slow, so it
          // reports the requests and their timings. Never the token: it is a header.
          trace: argv.includes("--verbose")
            ? (entry) => process.stderr.write(`${entry.method} ${entry.url} ${entry.status} ${entry.ms}ms\n`)
            : undefined,
        });
      })();
      return client;
    },
    createClientForToken,
    loadedToken: loadCredentials,
    openTokenPage: openTokenPageLazy,
    defaultFetchCount: async () => (await loadConfig()).fetchCount,
    interactive: Boolean(process.stdin.isTTY),
    isTTY: Boolean(process.stdout.isTTY),
    readStdinLine,
    tokenFile,
    // A pty that will not report its size still needs a table narrow enough to read.
    columns: process.stdout.columns || (process.stdout.isTTY ? 80 : undefined),
    writeStderr: (text) => process.stderr.write(text),
    writeOutput: (text, output) => writeOutput(text, { output }),
    writeStdout: (text) => process.stdout.write(text),
  };
}

async function readStdinLine(): Promise<string> {
  process.stdin.setEncoding("utf8");
  let buffered = "";
  for await (const chunk of process.stdin) {
    buffered += chunk;
    const newline = buffered.indexOf("\n");
    if (newline >= 0) return buffered.slice(0, newline);
  }
  return buffered;
}

// Ed saves whatever index array it is sent, so a choice past the end, or any choice on a
// question without choices (custom questions answer through template fields), would
// store a response Ed may mark. Check against the slide's questions before writing.
async function assertChoicesFit(
  client: EdClient,
  slideId: number,
  questionId: number,
  choices: number[]
): Promise<void> {
  const question = (await client.fetchSlideQuestions(slideId)).find((entry) => entry.id === questionId);
  if (!question) {
    throw new CliError("usage", `Question ${questionId} is not on slide ${slideId}.`);
  }
  if (question.answers.length === 0) {
    throw new CliError(
      "usage",
      `Question ${questionId} (${question.type || "unknown type"}) has no choices; answer it in Ed.`
    );
  }
  const outOfRange = choices.find((choice) => choice > question.answers.length);
  if (outOfRange !== undefined) {
    throw new CliError(
      "usage",
      `--choice ${outOfRange} is out of range; question ${questionId} has ${question.answers.length} choices.`
    );
  }
}

function outputAction<Arguments extends unknown[]>(
  runtime: CliRuntime,
  action: (client: EdClient, command: Command, ...args: Arguments) => Promise<unknown>
): (...args: [...Arguments, Command]) => Promise<void> {
  return async (...args): Promise<void> => {
    const command = args.at(-1) as Command;
    const result = await action(await runtime.createClient(), command, ...args.slice(0, -1) as Arguments);
    await writeValue(runtime, command, result);
  };
}

function textAction<Arguments extends unknown[]>(
  runtime: CliRuntime,
  action: (client: EdClient, command: Command, ...args: Arguments) => Promise<string>
): (...args: [...Arguments, Command]) => Promise<void> {
  return async (...args): Promise<void> => {
    const command = args.at(-1) as Command;
    const text = await action(await runtime.createClient(), command, ...args.slice(0, -1) as Arguments);
    await writeText(runtime, text, outputOptions(command).output);
  };
}

interface MutationPlan {
  /** Extra context printed on stderr for --dry-run, such as generated Ed XML. */
  details?: string;
  summary: string;
}

function mutationAction<Plan extends MutationPlan, Arguments extends unknown[]>(
  runtime: CliRuntime,
  plan: (command: Command, ...args: Arguments) => Plan | Promise<Plan>,
  action: (
    command: Command,
    plan: Plan,
    ...args: Arguments
  ) => Promise<unknown>
): (...args: [...Arguments, Command]) => Promise<void> {
  return async (...args): Promise<void> => {
    const command = args.at(-1) as Command;
    const actionArgs = args.slice(0, -1) as Arguments;
    const options = outputOptions(command);
    const prepared = await plan(command, ...actionArgs);
    const accepted = await confirm(prepared, {
      yes: Boolean(options.yes),
      dryRun: Boolean(options.dryRun),
      interactive: runtime.interactive,
    });
    if (options.dryRun && prepared.details) {
      runtime.writeStderr(`${prepared.details}\n`);
    }
    if (!accepted) return;
    await writeValue(
      runtime,
      command,
      await action(command, prepared, ...actionArgs)
    );
  };
}

async function readMarkdownBody(options: { body?: string; bodyFile?: string }, ui: Ui): Promise<string> {
  if (options.body !== undefined && options.bodyFile !== undefined) {
    throw new CliError("usage", "Use only one of --body or --body-file.");
  }
  if (options.body === undefined && options.bodyFile === undefined && !ui.interactive) {
    throw new CliError("usage", "Provide the post body with --body or --body-file.");
  }
  // A person at a terminal writes the body in their editor, as they would a commit message.
  const body = options.body ?? (options.bodyFile === undefined
    ? await ui.editor("Post body (Markdown)")
    : options.bodyFile === "-"
      ? await readStdin()
      : await readFile(options.bodyFile, "utf8"));
  if (!body.trim()) {
    throw new CliError("usage", "The post body must not be empty.");
  }
  return body;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * What a person wants to see per row. Every field stays in --json; a table that
 * carries eleven columns has to shave them all down to nothing to fit a terminal,
 * so the human format picks the few that identify the row.
 */
const TABLE_COLUMNS: Readonly<Record<string, readonly [string, string][]>> = {
  "threads list": [["number", "#"], ["title", "title"], ["category", "category"], ["flags", "flags"], ["createdAt", "created"]],
  "threads search": [["number", "#"], ["title", "title"], ["category", "category"], ["flags", "flags"], ["createdAt", "created"]],
  "lessons list": [["number", "#"], ["title", "title"], ["moduleName", "module"], ["status", "status"], ["dueAt", "due"]],
  "units list": [["id", "id"], ["code", "code"], ["name", "name"], ["status", "status"]],
  activity: [["kind", "kind"], ["courseCode", "unit"], ["title", "title"], ["createdAt", "created"]],
};

// Grade statuses the shared vocabulary does not know; its own words already cover the rest.
const STATUS_TONES: Readonly<Record<string, Tone>> = { unavailable: "danger", unreleased: "warning" };

function commandPath(command: Command): string {
  const names: string[] = [];
  for (let current: Command | null = command; current?.parent; current = current.parent) {
    names.unshift(current.name());
  }
  return names.join(" ");
}

async function writeValue(runtime: CliRuntime, command: Command, value: unknown): Promise<void> {
  const options = outputOptions(command);
  const format = resolveFormat(options, runtime.isTTY);
  const fields = options.fields?.split(",").map((field) => field.trim()).filter(Boolean);
  // Colour rides on the table alone: a file, a pipe or --json never carries escape codes.
  const theme = format === "table" && !options.output ? createTheme(colorEnabled({ isTTY: runtime.isTTY }) && options.color !== false) : undefined;
  // Pretty JSON is for a person reading it; a pipe only pays for the whitespace.
  await writeText(
    runtime,
    render(value, {
      format,
      fields,
      columns: fields?.length ? undefined : TABLE_COLUMNS[commandPath(command)],
      width: runtime.columns,
      pretty: runtime.isTTY,
      tones: STATUS_TONES,
      ...(theme ? { theme } : {}),
    }),
    options.output,
  );
}

async function writeText(runtime: CliRuntime, text: string, output?: string): Promise<void> {
  const normalized = text.endsWith("\n") ? text : `${text}\n`;
  if (runtime.writeOutput) {
    await runtime.writeOutput(normalized, output);
    return;
  }
  if (output) {
    await writeOutput(normalized, { output });
    return;
  }
  runtime.writeStdout(normalized);
}

function outputOptions(command: Command): GlobalOptions {
  return command.optsWithGlobals() as GlobalOptions;
}

function withThreadFilters(command: Command): Command {
  return command
    .option("-n, --limit <count>", "Maximum threads to return", positiveInteger("--limit"))
    .addOption(maxAlias(command))
    .addOption(command.createOption(
      "-s, --sort <order>",
      "Ed sort order; defaults to new and pinned threads may remain first."
    ).choices([...SORT_OPTIONS]).default("new"))
    .option("-c, --category <category>", "Filter by exact top-level category.")
    .option("--subcategory <subcategory>", "Filter by exact second-level subcategory.")
    .option("-t, --type <type>", "Filter by thread type.")
    .option("--answered", "Only answered threads.")
    .option("--unanswered", "Only unanswered threads.")
    .option("--unread", "Only threads Ed reports as unseen.")
    .option("--offset <count>", "Skip this many threads before filtering.", nonNegativeInteger, 0)
    .option(
      "--since <when>",
      "Only threads created at or after an ISO date or a relative offset such as 7d.",
      (value: string) => value.trim().toLowerCase() === "last" ? "last" : parseSinceValue(value)
    );
}

async function threadListOptions(
  runtime: CliRuntime,
  command: Command,
  unit: string,
  client: EdClient,
  started = new Date()
): Promise<ThreadListOptions> {
  const options = command.opts();
  assertThreadFilterCombination(options);
  const courseId = await resolveCourseId(client, unit);
  let since = options.since;
  if (since === "last") {
    const { defaultStateFile, readThreadCursor } = await import("./state.js");
    since = await readThreadCursor(courseId, started, runtime.stateFile ?? defaultStateFile());
  }
  return {
    answered: options.answered ? true : options.unanswered ? false : undefined,
    category: options.category,
    unread: Boolean(options.unread),
    courseId,
    limit: options.limit ?? options.max ?? await runtime.defaultFetchCount(),
    offset: options.offset,
    since,
    sort: options.sort,
    subcategory: options.subcategory,
    threadType: options.type,
  };
}

function shouldAdvanceCursor(command: Command): boolean {
  const options = command.opts();
  return command.name() === "list" && options.since === "last" &&
    !options.category?.trim() && !options.subcategory?.trim() && !options.type?.trim() &&
    !options.answered && !options.unanswered && !options.unread && options.offset === 0 && options.sort === "new";
}

/** --max was renamed to --limit in 0.7.1; kept hidden so existing scripts still run. */
function maxAlias(command: Command) {
  return command.createOption("--max <count>").hideHelp().argParser(positiveInteger("--max"));
}

function positiveInteger(name: string): (value: string) => number {
  return (value) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new CliError("usage", `${name} must be a positive integer.`);
    }
    return parsed;
  };
}

export function parseFileTarget(value: string): FileTarget {
  const normalized = value.trim();
  if (!/^thread:/i.test(normalized)) {
    return { kind: "lesson", id: positiveInteger("<target>")(normalized) };
  }
  const reference = normalized.slice("thread:".length).trim();
  if (!reference) {
    throw new CliError("usage", "Thread target must be thread:<id> or thread:<unit>#<number>.");
  }
  return { kind: "thread", reference };
}

function nonNegativeInteger(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new CliError("usage", "Value must be an integer greater than or equal to 0.");
  }
  return parsed;
}

function unitIdentifier(value: string): string {
  const normalized = value.trim();
  if (normalized) return normalized;
  throw new CliError("usage", "Unit ID or code must not be empty.");
}

function nonNegativeNumber(name: string): (value: string) => number {
  return (value) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new CliError("usage", `${name} must be greater than or equal to 0.`);
    }
    return parsed;
  };
}

function collectPositiveInteger(name: string): (value: string, previous: number[]) => number[] {
  const parse = positiveInteger(name);
  return (value, previous) => [...previous, parse(value)];
}

export async function run(argv = process.argv, runtime?: CliRuntime): Promise<number> {
  const rawArgs = argv.slice(2);
  if (rawArgs.length === 1 && (rawArgs[0] === "--version" || rawArgs[0] === "-V")) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const args = insertDefaultVerb(rawArgs, NOUNS);
  const interactive = runtime?.interactive ?? Boolean(process.stdin.isTTY);
  const isTTY = runtime?.isTTY ?? Boolean(process.stdout.isTTY);
  // One rule for who is on the other end: a person at a terminal reading a table gets
  // asked for what they left out; a pipe, --json or an agent's shell gets the usage error.
  const human = detectAudience({
    stdin: { isTTY: interactive },
    stdout: { isTTY },
    env: process.env,
    format: formatFromArgv(args, isTTY),
  }) === "human";
  const ui = createUi({ input: process.stdin, output: process.stderr, interactive: human });
  const selectedRuntime = runtime ?? createDefaultRuntime(ui, argv);
  let program: Command | undefined;
  try {
    await parseWithPrompts(() => (program = createProgram(selectedRuntime, ui)), args, { ui, fillers: { unit: pickUnit(selectedRuntime, ui) } });
    return 0;
  } catch (error) {
    if (isInformationalExit(error)) return 0;
    const normalized = normalizeEdError(error);
    const format = program
      ? safeErrorFormat(program, selectedRuntime.isTTY)
      : formatFromArgv(args, selectedRuntime.isTTY);
    const reported = reportError(normalized, format);
    selectedRuntime.writeStderr(reported.text);
    return reported.exitCode;
  }
}

// A person who typed `edstem threads` is shown their units rather than a usage error.
function pickUnit(runtime: CliRuntime, ui: Ui): ArgumentFiller {
  return async () => {
    const { courses } = await (await runtime.createClient()).fetchUser();
    const active = courses.filter((course) => course.status.toLowerCase() !== "archived");
    return ui.select("Which unit?", active.map((course) => ({ value: String(course.id), label: course.name, hint: course.code })));
  };
}

function safeErrorFormat(program: Command, isTTY: boolean): OutputFormat {
  try {
    return resolveFormat(program.opts() as FormatOptions, isTTY);
  } catch {
    return isTTY ? "table" : "json";
  }
}

if (isMainModule(import.meta.url)) {
  void run().then((exitCode) => {
    process.exitCode = exitCode;
  });
}
