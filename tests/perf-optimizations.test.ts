import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createProgram, hasSinceLastFlag, run, type CliRuntime } from "../src/cli.js";
import { CLI_ROOT_HELP } from "../src/cli-help.js";
import { loadConfig } from "../src/config.js";
import { downloadLessonFiles } from "../src/download.js";
import { createMemoryReadCache, EdClient, type EdReadCache, type FetchLike } from "../src/ed/client.js";
import { listThreadFiles } from "../src/ed/files.js";
import { compileRawThreadFilter, filterThreads } from "../src/ed/filter.js";
import { listGrades, listThreads, readLessons } from "../src/ed/operations.js";
import { decodeHtmlEntities, extractEdFileTags } from "../src/ed/xml.js";
import { renderEdText } from "../src/markdown.js";
import { buildForumCatchup } from "../src/mcp/widgets.js";
import { createFlatFileReadCache } from "../src/read-cache.js";
import { clearDiskUserCache, readDiskUserCache, writeDiskUserCache } from "../src/user-cache.js";

describe("performance optimizations and edge cases", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { force: true, recursive: true })));
  });

  async function tempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it("renders Ed XML entities, pre blocks, lists, and self-closing links accurately", () => {
    const xml = [
      '<document version="2.0">',
      '<heading level="1">Title &amp; &quot;Quotes&quot;</heading>',
      "<paragraph>Bold <bold>a</bold>, italic <italic>b</italic>, code <code>x &lt; y &amp;&amp; &#39;z&#39;</code>, ",
      '<link href="https://example.com/?a=1&amp;b=2"/>.</paragraph>',
      '<list style="number">',
      "<list-item><paragraph>One<break/>two</paragraph></list-item>",
      "<list-item><paragraph>Three</paragraph></list-item>",
      "</list>",
      "<pre>if (a &lt; b) {\n  return &#x30;;\n}</pre>",
      '<file filename=\'a &amp; b.pdf\' url="https://static.edusercontent.com/files/doc?x=1&amp;y=2"/>',
      "</document>",
    ].join("");

    const md = renderEdText(xml);
    expect(md).toContain('# Title & "Quotes"');
    expect(md).toContain("Bold **a**, italic *b*, code `x < y && 'z'`, [https://example.com/?a=1&b=2](https://example.com/?a=1&b=2).");
    expect(md).toContain("1. One\n  two\n2. Three");
    expect(md).toContain("```\nif (a < b) {\n  return 0;\n}\n```");
    expect(md).toContain("File: [a & b.pdf](https://static.edusercontent.com/files/doc?x=1&y=2)");
  });

  it("extracts file tags with single quotes and HTML entities without node-html-parser", () => {
    const files = listThreadFiles({
      answers: [],
      author: null,
      category: "",
      comments: [],
      content: `<document><file name='notes &amp; slides.pdf' url="https://static.edusercontent.com/files/a?k=1&amp;v=2"/></document>`,
      courseId: 100,
      createdAt: "",
      document: "",
      id: 1,
      isAnonymous: false,
      isAnswered: false,
      isEndorsed: false,
      isLocked: false,
      isPinned: false,
      isPrivate: false,
      isSeen: true,
      isStarred: false,
      isWatched: null,
      metrics: { flagCount: 0, newReplyCount: 0, replyCount: 0, starCount: 0, uniqueViewCount: 0, unresolvedCount: 0, viewCount: 0, voteCount: 0 },
      number: 1,
      subcategory: "",
      subsubcategory: "",
      title: "T",
      type: "post",
      updatedAt: "",
      userId: 1,
      vote: 0,
    });
    expect(files).toEqual([
      {
        filename: "notes & slides.pdf",
        source: "thread",
        threadId: 1,
        url: "https://static.edusercontent.com/files/a?k=1&v=2",
      },
    ]);
  });

  it("handles inline YAML comments, complex YAML fallback, and mtime invalidation in loadConfig", async () => {
    const dir = await tempDir("edstem-cfg-");
    const file = join(dir, "config.yaml");
    await writeFile(file, "fetch:\n  count: 25 # inline comment\nrateLimit:\n  maxRetries: 4\n  retryBaseDelay: 1.5\n", "utf8");
    expect(await loadConfig(file)).toMatchObject({ fetchCount: 25, maxRetries: 4, retryBaseDelayMs: 1500 });

    // Complex flow YAML triggers dynamic `yaml` fallback
    await writeFile(file, "{ fetch: { count: 42 }, rateLimit: { maxRetries: 2, retryBaseDelay: 0.5 } }\n", "utf8");
    expect(await loadConfig(file)).toMatchObject({ fetchCount: 42, maxRetries: 2, retryBaseDelayMs: 500 });
  });

  it("caches and isolates user metadata by base URL and token hash on disk", async () => {
    const dir = await tempDir("edstem-ucache-");
    const cacheFile = join(dir, "user-cache.json");
    const sample = {
      courses: [{ code: "CS101", id: 100, name: "Intro", role: "student", session: "S1", status: "active", year: "2026" }],
      user: { avatar: "", courseRole: "student", email: "a@b.c", id: 1, name: "A", role: "student" },
    };
    await writeDiskUserCache(cacheFile, "https://edstem.org/api/", "tok-1", sample);
    expect(await readDiskUserCache(cacheFile, "https://edstem.org/api/", "tok-1")).toEqual(sample);
    expect(await readDiskUserCache(cacheFile, "https://edstem.org/api/", "tok-2")).toBeUndefined();
    expect(await readDiskUserCache(cacheFile, "https://us.edstem.org/api/", "tok-1")).toBeUndefined();
    await clearDiskUserCache(cacheFile);
    expect(await readDiskUserCache(cacheFile, "https://edstem.org/api/", "tok-1")).toBeUndefined();
  });

  it("skips pre-flight fetchThread on replies send when numeric ID + --as + no --to", async () => {
    const fetch = vi.fn<FetchLike>(async (_input, init) => {
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ comment: { id: 9999, type: "comment", user_id: 1 } }), { status: 200 });
      }
      throw new Error("Unexpected GET");
    });
    const client = new EdClient({ fetch, token: "secret" });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const runtime: CliRuntime = {
      createClient: async () => client,
      createClientForToken: async () => client,
      defaultFetchCount: async () => 30,
      interactive: false,
      isTTY: false,
      openTokenPage: async () => {},
      readStdinLine: async () => "",
      tokenFile: "/missing",
      writeStderr: (t) => stderr.push(t),
      writeStdout: (t) => stdout.push(t),
    };

    const code = await run(
      ["node", "edstem", "replies", "send", "5001", "--as", "comment", "--body", "Hello", "--yes", "--json"],
      runtime
    );
    expect(code).toBe(0);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(JSON.parse(stdout.join(""))).toMatchObject({ id: 9999, threadId: 5001 });
  });

  it("fails fast on invalid flag combinations before creating a client", async () => {
    const createClient = vi.fn();
    const stderr: string[] = [];
    const runtime: CliRuntime = {
      createClient,
      createClientForToken: vi.fn(),
      defaultFetchCount: async () => 30,
      interactive: false,
      isTTY: false,
      openTokenPage: async () => {},
      readStdinLine: async () => "",
      tokenFile: "/missing",
      writeStderr: (t) => stderr.push(t),
      writeStdout: () => {},
    };

    expect(await run(["node", "edstem", "threads", "100", "--answered", "--unanswered", "--json"], runtime)).toBe(2);
    expect(await run(["node", "edstem", "files", "get", "thread:5001", "--slide", "10", "--json"], runtime)).toBe(2);
    expect(await run(["node", "edstem", "threads", "show", "not-a-ref", "--json"], runtime)).toBe(2);
    expect(createClient).not.toHaveBeenCalled();
  });

  it("uses 100-item speculative parallel batches to scan deep forums in listThreads and widgets", async () => {
    const makePage = (offset: number, size: number) =>
      Array.from({ length: size }, (_, i) => ({
        course_id: 100,
        created_at: new Date().toISOString(),
        document: offset + i === 850 ? "needle match" : "other",
        id: offset + i + 1,
        number: offset + i + 1,
        title: offset + i === 850 ? "Found it" : `Thread ${offset + i}`,
        type: "question",
      }));

    let inFlight = 0;
    let maxInFlight = 0;
    const fetch = vi.fn<FetchLike>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/user") {
        return new Response(JSON.stringify({
          courses: [{ course: { code: "CS101", id: 100, name: "CS" }, role: { role: "student" } }],
          user: { id: 1, name: "A" },
        }));
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      const offset = Number(url.searchParams.get("offset") || 0);
      const limit = Number(url.searchParams.get("limit") || 30);
      return new Response(JSON.stringify({ threads: offset < 900 ? makePage(offset, Math.min(limit, 900 - offset)) : [] }));
    });
    const client = new EdClient({ fetch, token: "secret" });

    const found = await listThreads(client, { courseId: 100, limit: 5, query: "needle", sort: "new" });
    expect(found).toHaveLength(1);
    expect(found[0]?.id).toBe(851);
    expect(maxInFlight).toBeGreaterThan(1);

    maxInFlight = 0;
    const catchup = await buildForumCatchup(client, 100, 14);
    expect((catchup.view.threads as unknown[]).length).toBe(900);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it("keeps fast-path CLI_ROOT_HELP aligned with Commander non-TTY help output", () => {
    const program = createProgram();
    program.configureOutput({
      getOutHasColors: () => false,
      getOutHelpWidth: () => undefined as unknown as number,
    });
    // Normalize inter-column padding so parity holds across cli-kit 0.11 (padded) and compact non-TTY layouts.
    const normalize = (text: string) =>
      text.split("\n").map((line) => line.replace(/^(\s{2}\S.*?)\s{2,}/, "$1  ")).join("\n");
    expect(normalize(CLI_ROOT_HELP)).toBe(normalize(program.helpInformation()));
  });

  it("supports flat-file read cache round-trip, isolation, TTL expiry, bypass, and targeted invalidation", async () => {
    const cacheRoot = await tempDir("edstem-rcache-");
    const c1 = createFlatFileReadCache("https://edstem.org/api/", "tok-1", { cacheRoot });
    const c2 = createFlatFileReadCache("https://edstem.org/api/", "tok-2", { cacheRoot });

    await c1.set("threads", "100:30:0:new", { items: [1, 2, 3] }, 60_000);
    await c1.set("lessons", "100", { lessons: ["L1"] }, 60_000);

    expect(await c1.get("threads", "100:30:0:new")).toEqual({ items: [1, 2, 3] });
    expect(await c2.get("threads", "100:30:0:new")).toBeUndefined();

    // Bypass mode skips reads but still permits refreshing disk entries
    const bypass = createFlatFileReadCache("https://edstem.org/api/", "tok-1", { cacheRoot, readOnlyBypass: true });
    expect(await bypass.get("threads", "100:30:0:new")).toBeUndefined();
    await bypass.set("threads", "100:30:0:new", { items: [4, 5] }, 60_000);
    expect(await c1.get("threads", "100:30:0:new")).toEqual({ items: [4, 5] });

    // Kind-specific bypass leaves other kinds cached
    const threadBypass = createFlatFileReadCache("https://edstem.org/api/", "tok-1", {
      bypassReadKinds: ["threads"],
      cacheRoot,
    });
    expect(await threadBypass.get("threads", "100:30:0:new")).toBeUndefined();
    expect(await threadBypass.get("lessons", "100")).toEqual({ lessons: ["L1"] });

    // Targeted invalidation clears only specified kinds
    await c1.invalidate(["threads"]);
    expect(await c1.get("threads", "100:30:0:new")).toBeUndefined();
    expect(await c1.get("lessons", "100")).toEqual({ lessons: ["L1"] });

    // TTL expiry
    await c1.set("thread", "id:1", { id: 1 }, 1);
    await new Promise((r) => setTimeout(r, 10));
    expect(await c1.get("thread", "id:1")).toBeUndefined();
  });

  it("raw-JSON pre-filter matches identical threads as filterThreads and invalidates readCache on writes", async () => {
    let calls = 0;
    const rawThreads = [
      {
        category: "Assignments",
        created_at: "2026-09-10T10:00:00Z",
        document: "Memory leak debugging tips",
        id: 1,
        is_answered: false,
        is_pinned: false,
        is_seen: false,
        number: 1,
        title: "Assignment 3 leak",
        type: "question",
      },
      {
        category: "Lectures",
        created_at: "2026-09-01T10:00:00Z",
        document: "Week 1 slides",
        id: 2,
        is_answered: true,
        is_pinned: true,
        is_seen: true,
        number: 2,
        title: "Welcome",
        type: "announcement",
      },
    ];
    const fetch = vi.fn<FetchLike>(async (input, init) => {
      calls += 1;
      const url = new URL(String(input));
      if (init?.method === "POST") {
        return new Response("", { status: 200 });
      }
      if (url.pathname.endsWith("/threads")) {
        return new Response(JSON.stringify({ threads: rawThreads, users: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ thread: rawThreads[0], users: [] }), { status: 200 });
    });

    const readCache = createMemoryReadCache(16);
    const client = new EdClient({ fetch, readCache, token: "secret" });

    const all = await client.fetchThreads(100, { limit: 100, offset: 0, sort: "new" });
    expect(calls).toBe(1);

    // Second fetch served from readCache (0 additional network requests)
    const filterOpts = {
      category: "assignments",
      query: "memory leak",
      since: new Date("2026-09-05T00:00:00Z"),
      type: "question",
      unanswered: true,
      unread: true,
    };
    const rawResult = await client.fetchFilteredThreadsPage(
      100,
      { limit: 100, offset: 0, sort: "new" },
      compileRawThreadFilter(filterOpts)
    );
    expect(calls).toBe(1);
    expect(rawResult.matches).toEqual(filterThreads(all, filterOpts));

    // Mutating write immediately invalidates threads cache
    await client.threadAction(1, "star");
    expect(calls).toBe(2);
    await client.fetchThreads(100, { limit: 100, offset: 0, sort: "new" });
    expect(calls).toBe(3);
  });

  it("ignores trailing speculative page errors when an earlier page satisfies stop conditions", async () => {
    const makePage = (offset: number, size: number) =>
      Array.from({ length: size }, (_, i) => ({
        course_id: 100,
        created_at: new Date().toISOString(),
        document: offset + i === 120 ? "needle match" : "other",
        id: offset + i + 1,
        number: offset + i + 1,
        title: offset + i === 120 ? "Match" : `Thread ${offset + i}`,
        type: "question",
      }));

    const fetch = vi.fn<FetchLike>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/user") {
        return new Response(JSON.stringify({
          courses: [{ course: { code: "CS101", id: 100, name: "CS" }, role: { role: "student" } }],
          user: { id: 1, name: "A" },
        }));
      }
      const offset = Number(url.searchParams.get("offset") || 0);
      if (offset === 0) return new Response(JSON.stringify({ threads: makePage(0, 100) }));
      if (offset === 100) return new Response(JSON.stringify({ threads: makePage(100, 40) })); // short page -> end of forum
      // Speculative trailing pages fail with 500 — must be ignored once offset=100 ends the walk
      return new Response("upstream failure", { status: 500 });
    });

    const client = new EdClient({ fetch, maxRetries: 0, token: "secret" });
    const found = await listThreads(client, { courseId: 100, limit: 5, query: "needle", sort: "new" });
    expect(found).toHaveLength(1);
    expect(found[0]?.id).toBe(121);

    const catchup = await buildForumCatchup(client, 100, 14);
    expect((catchup.view.threads as unknown[]).length).toBe(140);
  });

  it("handles <file> fallback text, XML PIs/DOCTYPE, comments/CDATA, math/Greek entities, pre breaks, and <a<b prose", () => {
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE document PUBLIC "-//Ed//DTD//EN" "ed.dtd">',
      "<document>",
      "<paragraph>Math: &alpha; &Alpha; &times; &le; &rarr; &frac12; &sup2; bad: &#0; &#xD800;</paragraph>",
      "<paragraph>Code prose: if (a<b && c>d) and <a<b stays intact.</paragraph>",
      '<paragraph title="<file url=\'https://static.edusercontent.com/files/spoof.pdf\'/>">Attr</paragraph>',
      '<!-- <file url="https://static.edusercontent.com/files/comment.pdf"/> -->',
      '<![CDATA[<file url="https://static.edusercontent.com/files/cdata.pdf"/>]]>',
      "<pre>line1<break/>line2<br>line3</pre>",
      '<file url="https://static.edusercontent.com/files/real.pdf" filename="real.pdf">Fallback text</file>',
      "</document>",
    ].join("");

    const md = renderEdText(xml);
    expect(md).not.toContain("<?xml");
    expect(md).not.toContain("DOCTYPE");
    expect(md).not.toContain("Fallback text");
    expect(md).toContain("Math: α Α × ≤ → ½ ² bad: \ufffd \ufffd");
    expect(md).toContain("Code prose: if (a<b && c>d) and <a<b stays intact.");
    expect(md).toContain("```\nline1\nline2\nline3\n```");
    expect(md).toContain("File: [real.pdf](https://static.edusercontent.com/files/real.pdf)");

    const files = listThreadFiles({
      answers: [],
      author: null,
      category: "",
      comments: [],
      content: xml,
      courseId: 100,
      createdAt: "",
      document: "",
      id: 9,
      isAnonymous: false,
      isAnswered: false,
      isEndorsed: false,
      isLocked: false,
      isPinned: false,
      isPrivate: false,
      isSeen: true,
      isStarred: false,
      isWatched: null,
      metrics: { flagCount: 0, newReplyCount: 0, replyCount: 0, starCount: 0, uniqueViewCount: 0, unresolvedCount: 0, viewCount: 0, voteCount: 0 },
      number: 9,
      subcategory: "",
      subsubcategory: "",
      title: "T",
      type: "post",
      updatedAt: "",
      userId: 1,
      vote: 0,
    });
    expect(files).toEqual([
      {
        filename: "real.pdf",
        source: "thread",
        threadId: 9,
        url: "https://static.edusercontent.com/files/real.pdf",
      },
    ]);
  });

  it("awaits async readCache invalidation and invalidates lessons cache on view=true fetches", async () => {
    let lessonCalls = 0;
    let invalidateCompleted = false;
    const baseCache = createMemoryReadCache(16);
    const readCache = {
      get: baseCache.get.bind(baseCache),
      invalidate: async (kinds?: readonly ("user" | "lessons" | "lesson" | "threads" | "thread" | "attempts" | "marking")[]) => {
        await new Promise((r) => setTimeout(r, 10));
        await baseCache.invalidate(kinds);
        invalidateCompleted = true;
      },
      set: baseCache.set.bind(baseCache),
    };
    const fetch = vi.fn<FetchLike>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/courses/100/lessons")) {
        lessonCalls += 1;
        return new Response(JSON.stringify({ lessons: [{ id: 10, module_id: 1, title: "L1" }], modules: [{ id: 1, name: "M1" }] }));
      }
      if (url.pathname.endsWith("/lessons/10")) {
        return new Response(JSON.stringify({ lesson: { id: 10, slides: [], title: "L1" } }));
      }
      return new Response(JSON.stringify({ slide: { id: 99, title: "S1", type: "document" } }));
    });

    const client = new EdClient({ fetch, readCache, token: "secret" });
    await client.fetchLessons(100);
    expect(lessonCalls).toBe(1);
    await client.fetchLessons(100);
    expect(lessonCalls).toBe(1);

    // view: true mutates read progress on Ed -> must invalidate cachedLessons & readCache
    await client.fetchLesson(10, { view: true });
    await client.fetchLessons(100);
    expect(lessonCalls).toBe(2);

    await client.fetchSlide(99, { view: true });
    await client.fetchLessons(100);
    expect(lessonCalls).toBe(3);

    invalidateCompleted = false;
    await client.invalidateCache();
    expect(invalidateCompleted).toBe(true);
  });

  it("preserves generic angle-bracket code inside <pre> and decodes HTML entities without prototype leaks", () => {
    const xml =
      "<document>" +
      "<pre>std::vector<int> values;<break/>Array<T> items;</pre>" +
      "<paragraph>caf&eacute; &euro; &Eacute; &Delta; &delta; &#128; safe: &constructor; &toString; &__proto__;</paragraph>" +
      "</document>";
    const md = renderEdText(xml);
    expect(md).toContain("```\nstd::vector<int> values;\nArray<T> items;\n```");
    expect(md).toContain("café € É Δ δ € safe: &constructor; &toString; &__proto__;");
  });

  it("settles all already-started slide writes before reporting partial failure in readLessons", async () => {
    let slide1Finished = false;
    const completedIds: number[] = [];
    const fetch = vi.fn<FetchLike>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/courses/100/lessons")) {
        return Response.json({ lessons: [{ id: 10, module_id: 1, title: "Week 1" }], modules: [{ id: 1, name: "M1" }] });
      }
      if (url.pathname.endsWith("/lessons/10")) {
        return Response.json({
          lesson: {
            id: 10,
            slides: Array.from({ length: 8 }, (_, i) => ({ id: i + 1, index: i + 1, title: `S${i + 1}`, type: "document" })),
            title: "Week 1",
          },
        });
      }
      if (init?.method === "PUT" && url.pathname.endsWith("/slides/1/complete")) {
        await new Promise((r) => setTimeout(r, 25));
        slide1Finished = true;
        completedIds.push(1);
        return new Response("", { status: 200 });
      }
      if (init?.method === "PUT" && url.pathname.endsWith("/slides/2/complete")) {
        return new Response("server boom", { status: 500 });
      }
      if (init?.method === "PUT") {
        const m = /slides\/(\d+)\/complete/.exec(url.pathname);
        if (m) completedIds.push(Number(m[1]));
        return new Response("", { status: 200 });
      }
      return new Response("", { status: 404 });
    });

    const client = new EdClient({ fetch, maxRetries: 0, token: "secret" });
    const [result] = await readLessons(client, 100, ["week"], { delaySeconds: 0 });
    expect(slide1Finished).toBe(true);
    expect(result?.success).toBe(false);
    expect(result?.partial).toBe(true);
    expect(result?.completedSlides).toBe(completedIds.length);
  });

  it("prevents an in-flight read from re-populating cache after an intervening write invalidation", async () => {
    let version = 1;
    let markFirstReadStarted!: () => void;
    const firstReadStarted = new Promise<void>((resolve) => { markFirstReadStarted = resolve; });
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
    let threadFetches = 0;

    const fetch = vi.fn<FetchLike>(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "POST") {
        version = 2;
        return new Response("", { status: 200 });
      }
      if (url.pathname.endsWith("/threads/500")) {
        threadFetches += 1;
        const myVersion = version;
        if (threadFetches === 1) {
          markFirstReadStarted();
          await firstReadGate;
        }
        return Response.json({
          thread: { id: 500, is_starred: myVersion === 2, number: 1, title: `v${myVersion}`, type: "post" },
          users: [],
        });
      }
      return new Response("", { status: 404 });
    });

    const client = new EdClient({ fetch, readCache: createMemoryReadCache(16), token: "secret" });
    const slowRead = client.fetchThread(500);
    await firstReadStarted;
    // Write happens while slowRead is genuinely in flight
    await client.threadAction(500, "star");
    releaseFirstRead();
    expect((await slowRead).title).toBe("v1");

    // Next read MUST NOT receive stale v1 from cache; it must fetch live v2
    const nextRead = await client.fetchThread(500);
    expect(nextRead.title).toBe("v2");
    expect(threadFetches).toBe(2);
  });

  it("deduplicates and refreshes page 0 when cached page 0 shifts against live page 1", async () => {
    // Initial state: threads 100..1 (100 items on page 0). Then thread 101 is posted on Ed,
    // shifting page 0 to [101..2] and page 1 to [1, 0] (with overlap on id 100 if page 0 was cached).
    let liveThreads = Array.from({ length: 100 }, (_, i) => ({
      course_id: 100, created_at: "2026-09-01T00:00:00Z", document: "match",
      id: 100 - i, number: 100 - i, title: `Thread ${100 - i}`, type: "question",
    }));

    const fetch = vi.fn<FetchLike>(async (input) => {
      const url = new URL(String(input));
      const offset = Number(url.searchParams.get("offset") || 0);
      const limit = Number(url.searchParams.get("limit") || 100);
      return Response.json({ threads: liveThreads.slice(offset, offset + limit), users: [] });
    });

    const client = new EdClient({ fetch, readCache: createMemoryReadCache(16), token: "secret" });
    // Populate cache for offset=0, limit=100 with [100..1]
    await client.fetchThreads(100, { limit: 100, offset: 0, sort: "new" });

    // New thread 101 arrives on Ed; now stream is [101, 100, ..., 1, 0] (102 items total)
    liveThreads = [
      { course_id: 100, created_at: "2026-09-02T00:00:00Z", document: "match", id: 101, number: 101, title: "Thread 101", type: "question" },
      ...liveThreads,
      { course_id: 100, created_at: "2026-08-31T00:00:00Z", document: "match", id: 0, number: 0, title: "Thread 0", type: "question" },
    ];

    // Filtered scan needing >100 items or non-first-page match triggers page 1 live fetch:
    // page 0 must refresh live so 101 is NOT hidden and id 1 is NOT duplicated!
    const found = await listThreads(client, { courseId: 100, limit: 102, query: "match", sort: "new" });
    const ids = found.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length); // zero duplicates
    expect(ids[0]).toBe(101); // newest thread 101 is NOT hidden
    expect(ids).toContain(1);
    expect(ids).toContain(0);
  });

  it("replaces stale cached page-0 titles and removes non-matching threads on multi-page refresh", async () => {
    let liveThreads = Array.from({ length: 100 }, (_, i) => ({
      course_id: 100,
      created_at: "2026-09-01T00:00:00Z",
      document: i === 0 ? "needle old" : i === 1 ? "needle removed" : "other",
      id: 100 - i,
      number: 100 - i,
      title: i === 0 ? "Old Title" : i === 1 ? "Stale Match" : `Other ${100 - i}`,
      type: "question",
    }));

    const fetch = vi.fn<FetchLike>(async (input) => {
      const url = new URL(String(input));
      const offset = Number(url.searchParams.get("offset") || 0);
      const limit = Number(url.searchParams.get("limit") || 100);
      return Response.json({ threads: liveThreads.slice(offset, offset + limit), users: [] });
    });

    const client = new EdClient({ fetch, readCache: createMemoryReadCache(16), token: "secret" });
    // Populate page 0 cache with stale titles/matches (ids 100 and 99 match "needle")
    await client.fetchThreads(100, { limit: 100, offset: 0, sort: "new" });

    // Live Ed updates thread 100's title, edits thread 99 so it no longer matches "needle",
    // and has a page-1 match at id 0.
    liveThreads = [
      { ...liveThreads[0]!, document: "needle updated", title: "New Title" },
      { ...liveThreads[1]!, document: "unrelated now", title: "Edited Out" },
      ...liveThreads.slice(2),
      { course_id: 100, created_at: "2026-08-31T00:00:00Z", document: "needle page1", id: 0, number: 0, title: "Page 1 Match", type: "question" },
    ];

    const found = await listThreads(client, { courseId: 100, limit: 10, query: "needle", sort: "new" });
    expect(found.map((t) => ({ id: t.id, title: t.title }))).toEqual([
      { id: 100, title: "New Title" },
      { id: 0, title: "Page 1 Match" },
    ]);
  });

  it("purges stale cache fills when invalidation lands while an async readCache.set is awaiting", async () => {
    const store = new Map<string, unknown>();
    let setStarted!: () => void;
    const setStartedPromise = new Promise<void>((r) => { setStarted = r; });
    let releaseSlowSet!: () => void;
    const slowSetGate = new Promise<void>((r) => { releaseSlowSet = r; });
    let firstSet = true;

    const slowAsyncCache: EdReadCache = {
      async get<T>(kind: string, key: string): Promise<T | undefined> {
        return store.get(`${kind}:${key}`) as T | undefined;
      },
      async set<T>(kind: string, key: string, value: T): Promise<void> {
        if (firstSet) {
          firstSet = false;
          setStarted();
          await slowSetGate;
        }
        store.set(`${kind}:${key}`, value);
      },
      async invalidate(kinds?: readonly string[]): Promise<void> {
        if (!kinds) {
          store.clear();
          return;
        }
        for (const k of [...store.keys()]) {
          if (kinds.some((kind) => k.startsWith(`${kind}:`))) store.delete(k);
        }
      },
    };

    let version = 1;
    let fetches = 0;
    const fetch = vi.fn<FetchLike>(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "POST") {
        version = 2;
        return new Response("", { status: 200 });
      }
      if (url.pathname.endsWith("/threads/500")) {
        fetches += 1;
        return Response.json({
          thread: { id: 500, number: 1, title: `v${version}`, type: "post" },
          users: [],
        });
      }
      return new Response("", { status: 404 });
    });

    const client = new EdClient({ fetch, readCache: slowAsyncCache, token: "secret" });
    const firstRead = client.fetchThread(500);
    await setStartedPromise;

    // Trigger invalidation while slowAsyncCache.set("thread", "id:500", v1) is mid-await
    const actionPromise = client.threadAction(500, "star");
    await Promise.resolve();
    releaseSlowSet();
    await Promise.all([firstRead, actionPromise]);

    // Subsequent read must NOT get stale v1 from cache
    const next = await client.fetchThread(500);
    expect(next.title).toBe("v2");
    expect(fetches).toBe(2);
  });

  it("decodes full HTML5 named entities including legacy semicolon-less forms without prototype leaks", () => {
    expect(decodeHtmlEntities("&NotEqualTilde; &copy 2026 &constructor;")).toBe("≂̸ © 2026 &constructor;");
    expect(decodeHtmlEntities("https://example.com/?a=1&copy=2&amp;b=3", true)).toBe(
      "https://example.com/?a=1&copy=2&b=3"
    );
    expect(renderEdText("<document><paragraph>&NotEqualTilde; &copy 2026</paragraph></document>")).toBe(
      "≂̸ © 2026"
    );
  });

  it("cleans up all .part files without orphans when a sibling fetch resolves after an earlier failure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "edstem-dl-orphan-"));
    try {
      let releaseSlowFetch!: () => void;
      const slowFetchGate = new Promise<void>((r) => { releaseSlowFetch = r; });

      const fetch = vi.fn<FetchLike>(async (input) => {
        const url = String(input);
        if (url.endsWith("/fail.pdf")) {
          return new Response("boom", { status: 500 });
        }
        // Slow sibling fetch resolves AFTER fail.pdf has already rejected
        setTimeout(() => releaseSlowFetch(), 25);
        await slowFetchGate;
        return new Response("pdf-bytes", {
          headers: { "content-type": "application/pdf" },
          status: 200,
        });
      });

      const client = new EdClient({ fetch, maxRetries: 0, token: "secret" });
      await expect(
        downloadLessonFiles(
          client,
          [
            { filename: "fail.pdf", mediaType: "application/pdf", source: "content", url: "https://static.edusercontent.com/files/fail.pdf" },
            { filename: "slow.pdf", mediaType: "application/pdf", source: "content", url: "https://static.edusercontent.com/files/slow.pdf" },
          ],
          { destination: dir }
        )
      ).rejects.toThrow();

      // Wait briefly to ensure no background worker creates a stray .part file afterwards
      await new Promise((r) => setTimeout(r, 40));
      const remaining = await readdir(dir);
      expect(remaining).toEqual([]);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  it("matches Unicode case folding (straße <-> STRAẞE) in both thread and raw filters", () => {
    const thread = {
      answers: [], author: null, category: "General", comments: [], content: "", courseId: 100,
      createdAt: "2026-09-01T00:00:00Z", document: "Die STRAẞE ist lang", id: 1,
      isAnonymous: false, isAnswered: false, isEndorsed: false, isLocked: false, isPinned: false,
      isPrivate: false, isSeen: false, isStarred: false, isWatched: null,
      metrics: { flagCount: 0, newReplyCount: 0, replyCount: 0, starCount: 0, uniqueViewCount: 0, unresolvedCount: 0, viewCount: 0, voteCount: 0 },
      number: 1, subcategory: "", subsubcategory: "", title: "German", type: "post", updatedAt: "", userId: 1, vote: 0,
    };
    expect(filterThreads([thread], { query: "straße" })).toHaveLength(1);
    expect(filterThreads([{ ...thread, document: "straße" }], { query: "STRAẞE" })).toHaveLength(1);

    const rawFilter = compileRawThreadFilter({ query: "straße" });
    expect(rawFilter.matchesRaw({ document: "Die STRAẞE ist lang", title: "German" })).toBe(true);
    const reverseRawFilter = compileRawThreadFilter({ query: "STRAẞE" });
    expect(reverseRawFilter.matchesRaw({ document: "straße", title: "German" })).toBe(true);
  });

  it("forces remaining pages live once any page hits live Ed so a stale cached later page never drops shifted matches", async () => {
    // Seed cache ONLY for offset=200 (stale old page 2 lacking thread 201), while offset=0 and 100 are live.
    let liveThreads = Array.from({ length: 250 }, (_, i) => ({
      course_id: 100,
      created_at: "2026-09-01T00:00:00Z",
      document: i === 200 ? "stale-other" : "other",
      id: 250 - i,
      number: 250 - i,
      title: `Thread ${250 - i}`,
      type: "question",
    }));

    const fetch = vi.fn<FetchLike>(async (input) => {
      const url = new URL(String(input));
      const offset = Number(url.searchParams.get("offset") || 0);
      const limit = Number(url.searchParams.get("limit") || 100);
      return Response.json({ threads: liveThreads.slice(offset, offset + limit), users: [] });
    });

    const client = new EdClient({ fetch, readCache: createMemoryReadCache(16), token: "secret" });
    // Pre-populate stale cache ONLY at offset=200
    await client.fetchThreads(100, { limit: 100, offset: 200, sort: "new" });

    // Now a new thread shifts a matching thread into offset=200 on live Ed!
    liveThreads = [
      { course_id: 100, created_at: "2026-09-02T00:00:00Z", document: "other", id: 251, number: 251, title: "New Top", type: "question" },
      ...liveThreads.slice(0, 199),
      { course_id: 100, created_at: "2026-09-01T00:00:00Z", document: "shifted-needle", id: 51, number: 51, title: "Shifted Match", type: "question" },
      ...liveThreads.slice(200),
    ];

    const found = await listThreads(client, { courseId: 100, limit: 10, query: "shifted-needle", sort: "new" });
    expect(found.map((t) => t.id)).toEqual([51]);
  });

  it("aborts sibling attachment fetch header waits immediately when another attachment returns 404", async () => {
    const dir = await mkdtemp(join(tmpdir(), "edstem-dl-abort-"));
    try {
      let siblingSignalAborted = false;
      const fetch = vi.fn<FetchLike>(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/missing.pdf")) {
          return new Response("Not Found", { status: 404 });
        }
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            siblingSignalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          signal?.addEventListener("abort", () => {
            siblingSignalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          }, { once: true });
        });
      });

      const client = new EdClient({ fetch, maxRetries: 0, token: "secret" });
      await expect(
        downloadLessonFiles(
          client,
          [
            { filename: "missing.pdf", mediaType: "application/pdf", source: "content", url: "https://static.edusercontent.com/files/missing.pdf" },
            { filename: "hanging.pdf", mediaType: "application/pdf", source: "content", url: "https://static.edusercontent.com/files/hanging.pdf" },
          ],
          { destination: dir }
        )
      ).rejects.toThrow(/404/);

      expect(siblingSignalAborted).toBe(true);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  it("skips literal <file> examples inside <pre> code blocks when extracting file tags", () => {
    const xml =
      "<document>" +
      '<pre>Example: <file filename="example.pdf" url="https://static.edusercontent.com/files/fake"/></pre>' +
      '<paragraph>Real attachment: <file filename="real.pdf" url="https://static.edusercontent.com/files/real"/></paragraph>' +
      "</document>";

    expect(extractEdFileTags(xml)).toEqual([
      { filename: "real.pdf", name: "", url: "https://static.edusercontent.com/files/real" },
    ]);
  });

  it("does not fire a stray unawaited fetchUser when listGrades by course code finds no attempt lessons", async () => {
    let userCalls = 0;
    const fetch = vi.fn<FetchLike>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/user")) {
        userCalls += 1;
        if (userCalls > 1) {
          return new Response("boom", { status: 500 });
        }
        return Response.json({
          courses: [{ course: { code: "CS101", id: 100, name: "Intro", status: "active" }, role: { role: "student" } }],
          user: { id: 42, name: "Ada" },
        });
      }
      if (url.pathname.endsWith("/courses/100/lessons")) {
        return Response.json({
          lessons: [{ id: 1, kind: "content", module_id: 1, title: "Reading" }],
          modules: [{ id: 1, name: "Week 1" }],
        });
      }
      return new Response("", { status: 404 });
    });

    const client = new EdClient({ fetch, maxRetries: 0, token: "secret", userCacheTtlMs: 0 });
    expect(await listGrades(client, "CS101", [])).toEqual([]);
    expect(userCalls).toBe(1);
  });

  it("refreshes cached pages before early-returning when a later sibling in the same batch hits live Ed", async () => {
    // Seed cache for offset=0 (100 non-matching) AND offset=100 (stale: only 10 items, short page that would end pagination
    // with a stale match "OldPage1"), while offset=200 is NOT cached (live).
    let liveThreads = [
      ...Array.from({ length: 100 }, (_, i) => ({
        course_id: 100, created_at: "2026-09-01T00:00:00Z", document: "other",
        id: 200 - i, number: 200 - i, title: `P0-${i}`, type: "question",
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        course_id: 100, created_at: "2026-09-01T00:00:00Z", document: i === 0 ? "needle" : "other",
        id: 100 - i, number: 100 - i, title: i === 0 ? "StalePage1" : `P1-${i}`, type: "question",
      })),
    ];

    const fetch = vi.fn<FetchLike>(async (input) => {
      const url = new URL(String(input));
      const offset = Number(url.searchParams.get("offset") || 0);
      const limit = Number(url.searchParams.get("limit") || 100);
      return Response.json({ threads: liveThreads.slice(offset, offset + limit), users: [] });
    });

    const client = new EdClient({ fetch, readCache: createMemoryReadCache(16), token: "secret" });
    // Pre-populate stale cache at offset=0 and offset=100 (offset=200 remains uncached -> hits live Ed)
    await client.fetchThreads(100, { limit: 100, offset: 0, sort: "new" });
    await client.fetchThreads(100, { limit: 100, offset: 100, sort: "new" });

    // Live Ed now has a fresh match on page 0 AND updated page 1 (full 100 items)
    liveThreads = [
      { course_id: 100, created_at: "2026-09-02T00:00:00Z", document: "needle", id: 300, number: 300, title: "FreshPage0", type: "question" },
      ...Array.from({ length: 99 }, (_, i) => ({
        course_id: 100, created_at: "2026-09-01T00:00:00Z", document: "other",
        id: 299 - i, number: 299 - i, title: `P0-${i}`, type: "question",
      })),
      ...Array.from({ length: 100 }, (_, i) => ({
        course_id: 100, created_at: "2026-09-01T00:00:00Z", document: i === 0 ? "needle" : "other",
        id: 199 - i, number: 199 - i, title: i === 0 ? "FreshPage1" : `P1-${i}`, type: "question",
      })),
    ];

    // Batch fetches [offset=100 (cached, short page!), offset=200 (live!), offset=300 (live!)].
    // Because offset=200 hit live Ed, cached offset=0 and offset=100 MUST refresh live BEFORE
    // cached offset=100 can early-return stale data!
    const found = await listThreads(client, { courseId: 100, limit: 2, query: "needle", sort: "new" });
    expect(found.map((t) => ({ id: t.id, title: t.title }))).toEqual([
      { id: 300, title: "FreshPage0" },
      { id: 199, title: "FreshPage1" },
    ]);
  });

  it("returns empty grades for numeric course IDs even when /api/user fails if no attempt lessons match", async () => {
    const fetch = vi.fn<FetchLike>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/user")) {
        return new Response("upstream error", { status: 500 });
      }
      if (url.pathname.endsWith("/courses/42/lessons")) {
        return Response.json({
          lessons: [{ id: 1, kind: "content", module_id: 1, title: "Reading" }],
          modules: [{ id: 1, name: "Week 1" }],
        });
      }
      return new Response("", { status: 404 });
    });

    const client = new EdClient({ fetch, maxRetries: 0, token: "secret", userCacheTtlMs: 0 });
    expect(await listGrades(client, 42, [])).toEqual([]);
  });

  it("bypasses stale read cache for pre-mutation reads (threads star and replies send --to)", async () => {
    const cacheRoot = await tempDir("edstem-premut-");
    const readCache = createFlatFileReadCache("https://edstem.org/api/", "secret", { cacheRoot });

    let liveStarred = false;
    let liveComments = [{ id: 900, type: "comment", user_id: 2 }];
    let starPosted = 0;
    let replyPosted = 0;

    // Seed stale disk cache: starred=true and missing comment 900
    await readCache.set("thread", "id:5001", {
      answers: [], author: null, category: "", comments: [], content: "", courseId: 100,
      createdAt: "", document: "", id: 5001, isAnonymous: false, isAnswered: false,
      isEndorsed: false, isLocked: false, isPinned: false, isPrivate: false, isSeen: false,
      isStarred: true, isWatched: false,
      metrics: { flagCount: 0, newReplyCount: 0, replyCount: 0, starCount: 0, uniqueViewCount: 0, unresolvedCount: 0, viewCount: 0, voteCount: 0 },
      number: 1, subcategory: "", subsubcategory: "", title: "Stale", type: "question",
      updatedAt: "", userId: 1, vote: 0,
    }, 60_000);

    const fetch = vi.fn<FetchLike>(async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "POST" && url.pathname.endsWith("/threads/5001/star")) {
        starPosted += 1;
        liveStarred = true;
        return new Response("", { status: 200 });
      }
      if (init?.method === "POST" && url.pathname.endsWith("/comments/900/comments")) {
        replyPosted += 1;
        return new Response(JSON.stringify({ comment: { id: 901, type: "comment", user_id: 1 } }), { status: 200 });
      }
      return new Response(JSON.stringify({
        thread: {
          answers: [], comments: liveComments, content: "", course_id: 100, id: 5001,
          is_starred: liveStarred, number: 1, title: "Live", type: "question", user_id: 1,
        },
        users: [],
      }), { status: 200 });
    });

    const client = new EdClient({ fetch, readCache, token: "secret" });
    const stdout: string[] = [];
    const runtime: CliRuntime = {
      createClient: async () => client,
      createClientForToken: async () => client,
      defaultFetchCount: async () => 30,
      interactive: false,
      isTTY: false,
      openTokenPage: async () => {},
      readStdinLine: async () => "",
      tokenFile: "/missing",
      writeStderr: () => {},
      writeStdout: (t) => stdout.push(t),
    };

    // Must ignore stale isStarred=true cache and actually POST /star
    expect(await run(["node", "edstem", "threads", "star", "5001", "--yes", "--json"], runtime)).toBe(0);
    expect(starPosted).toBe(1);
    expect(JSON.parse(stdout.join(""))).toMatchObject({ action: "star", changed: true, threadId: 5001 });

    // Re-seed stale cache without comment 900 -> replies send --to 900 must fetch live & succeed
    stdout.length = 0;
    await readCache.set("thread", "id:5001", {
      answers: [], author: null, category: "", comments: [], content: "", courseId: 100,
      createdAt: "", document: "", id: 5001, isAnonymous: false, isAnswered: false,
      isEndorsed: false, isLocked: false, isPinned: false, isPrivate: false, isSeen: false,
      isStarred: true, isWatched: false,
      metrics: { flagCount: 0, newReplyCount: 0, replyCount: 0, starCount: 0, uniqueViewCount: 0, unresolvedCount: 0, viewCount: 0, voteCount: 0 },
      number: 1, subcategory: "", subsubcategory: "", title: "Stale", type: "question",
      updatedAt: "", userId: 1, vote: 0,
    }, 60_000);
    expect(await run(["node", "edstem", "replies", "send", "5001", "--to", "900", "--body", "Hi", "--yes", "--json"], runtime)).toBe(0);
    expect(replyPosted).toBe(1);
  });

  it("refreshes stale disk cache when --fresh readOnlyBypass fetches fresh data", async () => {
    const cacheRoot = await tempDir("edstem-fresh-");
    const normalCache = createFlatFileReadCache("https://edstem.org/api/", "secret", { cacheRoot });
    await normalCache.set("thread", "id:77", {
      answers: [], author: null, category: "", comments: [], content: "", courseId: 100,
      createdAt: "", document: "", id: 77, isAnonymous: false, isAnswered: false,
      isEndorsed: false, isLocked: false, isPinned: false, isPrivate: false, isSeen: false,
      isStarred: false, isWatched: false,
      metrics: { flagCount: 0, newReplyCount: 0, replyCount: 0, starCount: 0, uniqueViewCount: 0, unresolvedCount: 0, viewCount: 0, voteCount: 0 },
      number: 7, subcategory: "", subsubcategory: "", title: "Stale Title", type: "post",
      updatedAt: "", userId: 1, vote: 0,
    }, 60_000);

    let liveFetches = 0;
    const fetch = vi.fn<FetchLike>(async () => {
      liveFetches += 1;
      return new Response(JSON.stringify({
        thread: { id: 77, number: 7, course_id: 100, title: "Fresh Title", type: "post", answers: [], comments: [] },
        users: [],
      }), { status: 200 });
    });

    // --fresh mode: bypass reads, but write fresh data back to disk
    const freshCache = createFlatFileReadCache("https://edstem.org/api/", "secret", { cacheRoot, readOnlyBypass: true });
    const freshClient = new EdClient({ fetch, readCache: freshCache, token: "secret" });
    const freshThread = await freshClient.fetchThread(77);
    expect(freshThread.title).toBe("Fresh Title");
    expect(liveFetches).toBe(1);

    // Subsequent normal run reads the refreshed disk cache without hitting Ed
    const warmClient = new EdClient({ fetch, readCache: normalCache, token: "secret" });
    const warmThread = await warmClient.fetchThread(77);
    expect(warmThread.title).toBe("Fresh Title");
    expect(liveFetches).toBe(1);
  });

  it("defers ambiguous YAML 1.2 constructs and prototype keys safely to the full YAML parser", async () => {
    const dir = await tempDir("edstem-yaml-hard-");
    const file = join(dir, "config.yaml");

    // YAML 1.2 hex integer & scientific float + comment-only & prototype safety
    await writeFile(file, "# comment only\n", "utf8");
    expect(await loadConfig(file)).toMatchObject({ fetchCount: 30, maxRetries: 3, retryBaseDelayMs: 1000 });

    await writeFile(file, "fetch:\n  count: 0x10\nrateLimit:\n  maxRetries: 2\n  retryBaseDelay: 1e0\n", "utf8");
    expect(await loadConfig(file)).toMatchObject({ fetchCount: 16, maxRetries: 2, retryBaseDelayMs: 1000 });

    await writeFile(file, "__proto__:\n  polluted: true\nfetch:\n  count: 15\n", "utf8");
    expect(await loadConfig(file)).toMatchObject({ fetchCount: 15 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // Duplicate keys must fall back to full YAML parser (which throws YAMLParseError)
    await writeFile(file, "fetch:\n  count: 10\n  count: 20\n", "utf8");
    await expect(loadConfig(file)).rejects.toThrow();
  });

  it("resolves non-numeric UNIT freshly on mutating commands so newly ambiguous codes fail safely", async () => {
    const staleUser = {
      courses: [{ code: "CS101", id: 100, name: "CS 101", role: "student", session: "S1", status: "active", year: "2026" }],
      user: { avatar: "", courseRole: "student", email: "a@b.c", id: 1, name: "A", role: "student" },
    };
    const fetch = vi.fn<FetchLike>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/user") {
        // Live Ed now has TWO CS101 courses -> ambiguous!
        return Response.json({
          courses: [
            { course: { code: "CS101", id: 100, name: "CS 101 S1", session: "S1", status: "active", year: "2026" }, role: { role: "student" } },
            { course: { code: "CS101", id: 200, name: "CS 101 S2", session: "S2", status: "active", year: "2026" }, role: { role: "student" } },
          ],
          user: { id: 1, name: "A" },
        });
      }
      throw new Error(`Unexpected mutation request: ${url.pathname}`);
    });

    const client = new EdClient({ fetch, initialUser: staleUser, token: "secret" });
    const stderr: string[] = [];
    const runtime: CliRuntime = {
      createClient: async () => client,
      createClientForToken: async () => client,
      defaultFetchCount: async () => 30,
      interactive: false,
      isTTY: false,
      openTokenPage: async () => {},
      readStdinLine: async () => "",
      tokenFile: "/missing",
      writeStderr: (t) => stderr.push(t),
      writeStdout: () => {},
    };

    expect(await run(["node", "edstem", "threads", "star", "CS101#1", "--yes", "--json"], runtime)).toBe(2);
    expect(stderr.join("")).toContain("is ambiguous");
    stderr.length = 0;
    expect(await run(["node", "edstem", "threads", "send", "CS101", "--title", "T", "--body", "B", "--yes", "--json"], runtime)).toBe(2);
    expect(stderr.join("")).toContain("is ambiguous");
  });

  it("still invalidates previously cached disk entries when writeDisabled (EDSTEM_NO_CACHE=1) runs a write", async () => {
    const cacheRoot = await tempDir("edstem-nocache-inv-");
    const normal = createFlatFileReadCache("https://edstem.org/api/", "tok", { cacheRoot });
    await normal.set("thread", "id:55", { title: "Cached" }, 60_000);
    expect(await normal.get("thread", "id:55")).toEqual({ title: "Cached" });

    // Opt-out client skips reads & fills, but invalidate() MUST still clear disk entries
    const optOut = createFlatFileReadCache("https://edstem.org/api/", "tok", {
      cacheRoot,
      readOnlyBypass: true,
      writeDisabled: true,
    });
    expect(await optOut.get("thread", "id:55")).toBeUndefined();
    await optOut.set("thread", "id:99", { title: "ShouldNotWrite" }, 60_000);
    expect(await normal.get("thread", "id:99")).toBeUndefined();

    await optOut.invalidate(["thread"]);
    expect(await normal.get("thread", "id:55")).toBeUndefined();
  });

  it("blocks cross-process stale disk fills even when invalidation runs against a cold cache directory", async () => {
    const cacheRoot = await tempDir("edstem-cold-xproc-");
    const reader = createFlatFileReadCache("https://edstem.org/api/", "tok", { cacheRoot });
    const mutator = createFlatFileReadCache("https://edstem.org/api/", "tok", {
      cacheRoot,
      readOnlyBypass: true,
      writeDisabled: true,
    });

    // Reader starts on a completely cold cache (scopeDir does not exist yet)
    const gen1 = await reader.captureGeneration!("thread");
    expect(await reader.get("thread", "id:77")).toBeUndefined();

    // Another process runs a mutation while reader's fetch is in flight, before scopeDir exists
    await mutator.invalidate(["thread"]);

    // Reader finishes its stale fetch and attempts to commit to disk -> must be discarded
    await reader.set("thread", "id:77", { title: "Stale" }, 60_000, gen1);
    const freshReader = createFlatFileReadCache("https://edstem.org/api/", "tok", { cacheRoot });
    expect(await freshReader.get("thread", "id:77")).toBeUndefined();

    // Subsequent fresh read after invalidation caches normally under the new generation
    const gen2 = await freshReader.captureGeneration!("thread");
    await freshReader.set("thread", "id:77", { title: "Fresh" }, 60_000, gen2);
    expect(await freshReader.get("thread", "id:77")).toEqual({ title: "Fresh" });

    // Full invalidate() without kinds also advances generation markers against concurrent cold readers
    const reader2 = createFlatFileReadCache("https://edstem.org/api/", "tok", { cacheRoot });
    const gen3 = await reader2.captureGeneration!("thread");
    expect(await reader2.get("thread", "id:88")).toBeUndefined();
    await mutator.invalidate();
    await reader2.set("thread", "id:88", { title: "StaleAfterFull" }, 60_000, gen3);
    expect(await freshReader.get("thread", "id:88")).toBeUndefined();
  });

  it("isolates per-request disk cache generation snapshots for { fresh: true } and overlapping GETs", async () => {
    const cacheRoot = await tempDir("edstem-fresh-overlap-");
    const readCache = createFlatFileReadCache("https://edstem.org/api/", "tok", { cacheRoot });
    const mutator = createFlatFileReadCache("https://edstem.org/api/", "tok", {
      cacheRoot,
      readOnlyBypass: true,
      writeDisabled: true,
    });

    let req1Started!: () => void;
    const req1StartedP = new Promise<void>((r) => { req1Started = r; });
    let releaseReq1!: () => void;
    const req1Gate = new Promise<void>((r) => { releaseReq1 = r; });
    let req2Started!: () => void;
    const req2StartedP = new Promise<void>((r) => { req2Started = r; });
    let releaseReq2!: () => void;
    const req2Gate = new Promise<void>((r) => { releaseReq2 = r; });

    let call = 0;
    const fetch = vi.fn<FetchLike>(async () => {
      call += 1;
      const myCall = call;
      if (myCall === 1) {
        req1Started();
        await req1Gate;
        return Response.json({ thread: { id: 500, number: 1, title: "StaleFreshOrOverlap", type: "post" }, users: [] });
      }
      if (myCall === 2) {
        req2Started();
        await req2Gate;
        return Response.json({ thread: { id: 500, number: 1, title: "NewerRead", type: "post" }, users: [] });
      }
      return Response.json({ thread: { id: 500, number: 1, title: "LiveV3", type: "post" }, users: [] });
    });

    const client = new EdClient({ fetch, readCache, token: "tok" });

    // Case A: { fresh: true } starts BEFORE cross-process invalidation and overlaps with a newer GET
    const req1 = client.fetchThread(500, { fresh: true });
    await req1StartedP;

    // Cross-process invalidation bumps disk generation
    await mutator.invalidate(["thread"]);

    // Overlapping GET on the SAME cache instance captures the NEW generation (must NOT overwrite req1's old gen!)
    const req2 = client.fetchThread(500);
    await req2StartedP;

    // req1 finishes FIRST with stale payload -> MUST NOT write under the new generation!
    releaseReq1();
    expect((await req1).title).toBe("StaleFreshOrOverlap");
    expect(await readCache.get("thread", "id:500")).toBeUndefined();

    // req2 finishes with newer payload -> writes cleanly under the new generation!
    releaseReq2();
    expect((await req2).title).toBe("NewerRead");
    expect((await readCache.get<{ title: string }>("thread", "id:500"))?.title).toBe("NewerRead");
  });

  it("detects whitespace-padded --since=last flags for thread cache bypass", () => {
    expect(hasSinceLastFlag(["node", "edstem", "threads", "list", "100", "--since= last "])).toBe(true);
    expect(hasSinceLastFlag(["node", "edstem", "threads", "list", "100", "--since=LAST"])).toBe(true);
    expect(hasSinceLastFlag(["node", "edstem", "threads", "list", "100", "--since", " last "])).toBe(true);
    expect(hasSinceLastFlag(["node", "edstem", "threads", "list", "100", "--since", "7d", "--since= last "])).toBe(true);
    expect(hasSinceLastFlag(["node", "edstem", "threads", "list", "100", "--", "--since=last"])).toBe(false);
    expect(hasSinceLastFlag(["node", "edstem", "threads", "list", "100", "--since=7d"])).toBe(false);
  });
});
