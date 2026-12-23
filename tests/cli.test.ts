import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CliError, createUi } from "@bunizao/cli-kit";

import { ED_REGIONS, type EdRegion } from "../src/regions.js";
import type { CliRuntime } from "../src/cli.js";
import { createProgram, onboardToken, run } from "../src/cli.js";
import { EdClient, type FetchLike } from "../src/ed/client.js";

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), "utf8"));
}

function makeRuntime(
  status = 200,
  isTTY = false,
  userInfo: unknown = fixture("user_info"),
  options: { stdinLine?: string; tokenFile?: string } = {},
  overrides: Record<string, unknown> = {}
): {
  fetch: ReturnType<typeof vi.fn<FetchLike>>;
  runtime: CliRuntime;
  stderr: string[];
  stdout: string[];
} {
  const responses: Record<string, unknown> = {
    "/api/user": userInfo,
    "/api/courses/100/threads": fixture("course_threads"),
    "/api/courses/100/threads/1": fixture("thread_detail"),
    "/api/courses/100/lessons": {
      lessons: [
        { course_id: 100, id: 7001, module_id: 1, title: "Workshop", type: "general" },
        { course_id: 100, id: 7002, module_id: 1, title: "Quiz", type: "quiz" },
      ],
      modules: [{ course_id: 100, id: 1, name: "Week 1" }],
    },
    "/api/threads/5001": fixture("thread_detail"),
    "/api/threads/5002": { thread: { course_id: 100, id: 5002, number: 2, type: "post" } },
    "/api/lessons/7001": {
      lesson: {
        id: 7001,
        slides: [{
          id: 10,
          index: 1,
          title: "Workshop Slides",
          type: "pdf",
          file_url: "https://static.edusercontent.com/files/slides",
        }],
      },
    },
    "/api/lessons/slides/10": {
      slide: {
        content: "<document><paragraph>Bring the starter repository.</paragraph></document>",
        course_id: 100,
        id: 10,
        index: 1,
        lesson_id: 7001,
        title: "Workshop Slides",
        type: "pdf",
        file_url: "https://static.edusercontent.com/files/slides",
      },
    },
    "/api/lessons/7002": {
      lesson: {
        id: 7002,
        outline: '<file filename="outline.pdf" url="https://static.edusercontent.com/files/shared"/>',
        slides: [{
          id: 11,
          index: 1,
          title: "Shared Slides",
          type: "pdf",
          file_url: "https://static.edusercontent.com/files/shared",
        }],
      },
    },
    ...overrides,
  };
  const created: Record<string, unknown> = {
    "/api/courses/100/threads": {
      thread: { course_id: 100, id: 5100, number: 44, title: "New thread", type: "question" },
    },
    "/api/threads/5001/comments": { comment: { id: 9100, type: "answer", user_id: 12345 } },
    "/api/threads/5002/comments": { comment: { id: 9101, type: "comment", user_id: 12345 } },
    "/api/comments/9001/comments": { comment: { id: 9102, type: "comment", user_id: 12345 } },
    "/api/comments/9010/comments": { comment: { id: 9103, type: "comment", user_id: 12345 } },
  };
  const fetch = vi.fn<FetchLike>().mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;
    if (init?.method === "POST") {
      return new Response(JSON.stringify(created[path] ?? {}), { status });
    }
    if (url.hostname.endsWith("edusercontent.com")) {
      return new Response("pdf-body", {
        headers: {
          "content-disposition": 'inline; filename="Workshop Slides.pdf"',
          "content-type": "application/pdf",
        },
        status,
      });
    }
    return new Response(JSON.stringify(status === 200 ? responses[path] : { code: "bad_token" }), { status });
  });
  const client = new EdClient({ fetch, token: "test-token" });
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    fetch,
    runtime: {
      createClient: async () => client,
      createClientForToken: async (token, region) => new EdClient({ apiBaseUrl: ED_REGIONS[region].apiBaseUrl, fetch, token }),
      openTokenPage: vi.fn().mockResolvedValue(undefined),
      defaultFetchCount: async () => 30,
      interactive: false,
      isTTY,
      readStdinLine: async () => options.stdinLine ?? "",
      tokenFile: options.tokenFile ?? join(tmpdir(), "edstem-cli-absent-token"),
      writeStderr: (text) => stderr.push(text),
      writeStdout: (text) => stdout.push(text),
    },
    stderr,
    stdout,
  };
}

describe("CLI", () => {
  it.each([
    ["star", "star", { is_starred: false }, { is_starred: true }],
    ["unstar", "unstar", { is_starred: true }, { is_starred: false }],
    ["watch", "watch", { is_watched: null }, { is_watched: true }],
    ["unwatch", "watch", { is_watched: true }, { is_watched: false }],
    ["upvote", "upvote", { vote: 0 }, { vote: 1 }],
    ["unvote", "unvote", { vote: 1 }, { vote: 0 }],
    ["mark-read", "read", { is_seen: false }, { is_seen: true }],
    ["mark-unread", "unread", { is_seen: true }, { is_seen: false }],
  ])("guards and applies the %s action", async (action, endpoint, before, after) => {
    const overrides = (state: object) => ({
      "/api/threads/5001": { thread: { id: 5001, number: 1, ...state } },
    });
    const apply = makeRuntime(200, false, fixture("user_info"), {}, overrides(before));
    expect(await run(["node", "edstem", "threads", action, "5001", "--yes", "--json"], apply.runtime)).toBe(0);
    expect(new URL(String(apply.fetch.mock.calls.at(-1)?.[0])).pathname).toBe(`/api/threads/5001/${endpoint}`);
    expect(apply.fetch.mock.calls.at(-1)?.[1]?.method).toBe("POST");
    expect(JSON.parse(apply.stdout.join(""))).toMatchObject({ changed: true, threadId: 5001 });
    expect(apply.stderr.join("")).toContain(`${action} thread 5001.`);

    const noOp = makeRuntime(200, false, fixture("user_info"), {}, overrides(after));
    expect(await run(["node", "edstem", "threads", action, "5001", "--yes", "--json"], noOp.runtime)).toBe(0);
    expect(noOp.fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
    expect(JSON.parse(noOp.stdout.join(""))).toMatchObject({ changed: false });

    const dry = makeRuntime(200, false, fixture("user_info"), {}, overrides(before));
    expect(await run(["node", "edstem", "threads", action, "5001", "--dry-run", "--json"], dry.runtime)).toBe(0);
    expect(dry.fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);

    const unconfirmed = makeRuntime(200, false, fixture("user_info"), {}, overrides(before));
    expect(await run(["node", "edstem", "threads", action, "5001", "--json"], unconfirmed.runtime)).toBe(2);
    expect(unconfirmed.fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
  });

  it("votes on owned nested comments and rejects foreign comment IDs before writing", async () => {
    const nested = makeRuntime();
    expect(await run(["node", "edstem", "threads", "upvote", "CS101#1", "--comment", "9010", "--yes", "--json"], nested.runtime)).toBe(0);
    expect(new URL(String(nested.fetch.mock.calls.at(-1)?.[0])).pathname).toBe("/api/comments/9010/upvote");
    const foreign = makeRuntime();
    expect(await run(["node", "edstem", "threads", "upvote", "5001", "--comment", "99", "--dry-run", "--json"], foreign.runtime)).toBe(2);
    expect(foreign.fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
    expect(foreign.stderr.join("")).toContain("does not belong");
  });

  it("requires --all for a unit read mutation and uses the course endpoint", async () => {
    const missing = makeRuntime();
    expect(await run(["node", "edstem", "threads", "mark-read", "CS101", "--dry-run", "--json"], missing.runtime)).toBe(2);
    expect(missing.fetch).not.toHaveBeenCalled();
    const all = makeRuntime();
    expect(await run(["node", "edstem", "threads", "mark-read", "CS101", "--all", "--yes", "--json"], all.runtime)).toBe(0);
    expect(new URL(String(all.fetch.mock.calls.at(-1)?.[0])).pathname).toBe("/api/courses/100/threads/read_all");
    const dry = makeRuntime();
    expect(await run(["node", "edstem", "threads", "mark-read", "100", "--all", "--dry-run", "--json"], dry.runtime)).toBe(0);
    expect(dry.fetch).not.toHaveBeenCalled();
  });

  it("fills an unfiltered limit of 250 across multiple pages", async () => {
    const test = makeRuntime();
    const threads = Array.from({ length: 300 }, (_, index) => ({ id: index + 1, number: index + 1 }));
    test.fetch.mockImplementation(async (input) => {
      const url = new URL(String(input));
      const offset = Number(url.searchParams.get("offset"));
      const limit = Math.min(Number(url.searchParams.get("limit")), 100);
      return Response.json({ threads: threads.slice(offset, offset + limit) });
    });

    expect(await run(["node", "edstem", "threads", "100", "--limit", "250", "--json"], test.runtime)).toBe(0);
    const result = JSON.parse(test.stdout.join("")) as Array<{ id: number }>;
    expect(result.map(({ id }) => id)).toEqual(threads.slice(0, 250).map(({ id }) => id));
    expect(test.fetch.mock.calls.map(([input]) => {
      const { searchParams } = new URL(String(input));
      return [searchParams.get("offset"), searchParams.get("limit")];
    })).toEqual([["0", "100"], ["100", "100"], ["200", "50"]]);
  });

  it("skips threads repeated by a post made between unfiltered pages", async () => {
    const test = makeRuntime();
    const threads = Array.from({ length: 300 }, (_, index) => ({ id: index + 1, number: index + 1 }));
    test.fetch.mockImplementation(async (input) => {
      const url = new URL(String(input));
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      const page = threads.slice(offset, offset + limit);
      if (offset === 0) threads.unshift({ id: 301, number: 301 });
      return Response.json({ threads: page });
    });

    expect(await run(["node", "edstem", "threads", "100", "--limit", "250", "--json"], test.runtime)).toBe(0);
    const result = JSON.parse(test.stdout.join("")) as Array<{ id: number }>;
    expect(result.map(({ id }) => id)).toEqual(Array.from({ length: 250 }, (_, index) => index + 1));
    expect(test.fetch.mock.calls.map(([input]) => {
      const { searchParams } = new URL(String(input));
      return [searchParams.get("offset"), searchParams.get("limit")];
    })).toEqual([["0", "100"], ["100", "100"], ["200", "51"]]);
  });

  it("stops an unfiltered listing when Ed keeps returning the same page", async () => {
    const test = makeRuntime();
    const threads = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, number: index + 1 }));
    test.fetch.mockImplementation(async (input) => {
      if (test.fetch.mock.calls.length > 10) throw new Error("listing did not stop");
      return Response.json({ threads: threads.slice(0, Number(new URL(String(input)).searchParams.get("limit"))) });
    });

    expect(await run(["node", "edstem", "threads", "100", "--limit", "250", "--json"], test.runtime)).toBe(0);
    expect(JSON.parse(test.stdout.join(""))).toHaveLength(100);
    expect(test.fetch).toHaveBeenCalledTimes(2);
  });

  it("pages past seen threads to fill an unread listing", async () => {
    const test = makeRuntime();
    test.fetch.mockImplementation(async (input) => {
      const url = new URL(String(input));
      const offset = Number(url.searchParams.get("offset"));
      return new Response(JSON.stringify({ threads: offset === 0
        ? Array.from({ length: 30 }, (_, id) => ({ id, is_seen: true }))
        : [{ id: 42, number: 42, is_seen: false }, { id: 43, is_seen: true }] }));
    });
    expect(await run(["node", "edstem", "threads", "100", "--unread", "--limit", "1", "--json"], test.runtime)).toBe(0);
    expect(JSON.parse(test.stdout.join(""))).toMatchObject([{ id: 42, flags: ["unseen"] }]);
    expect(test.fetch).toHaveBeenCalledTimes(2);
  });

  it("uses a seven-day first cursor and advances to the request start after output succeeds", async () => {
    const directory = await mkdtemp(join(tmpdir(), "edstem-cursor-"));
    const test = makeRuntime();
    test.runtime.stateFile = join(directory, "state.json");
    test.fetch.mockImplementation(async () => new Response(JSON.stringify({ threads: [
      { id: 1, created_at: new Date(Date.now() - 86400000).toISOString() },
      { id: 2, created_at: new Date(Date.now() - 8 * 86400000).toISOString() },
    ] })));
    try {
      const started = Date.now();
      expect(await run(["node", "edstem", "threads", "100", "--since", "last", "--json"], test.runtime)).toBe(0);
      expect(JSON.parse(test.stdout.join(""))).toMatchObject([{ id: 1 }]);
      const saved = JSON.parse(await readFile(test.runtime.stateFile, "utf8"));
      expect(Date.parse(saved["100"])).toBeGreaterThanOrEqual(started);
      expect(Date.parse(saved["100"])).toBeLessThanOrEqual(Date.now());
      expect(test.fetch.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["--category", "General"], ["--subcategory", "Help"], ["--type", "question"],
    ["--unread"], ["--answered"], ["--unanswered"], ["--offset", "1"], ["--sort", "old"],
  ])("reads the saved cursor without advancing a narrowed view %s", async (...flags) => {
    const directory = await mkdtemp(join(tmpdir(), "edstem-cursor-filter-"));
    const test = makeRuntime();
    test.runtime.stateFile = join(directory, "state.json");
    const original = '{"100":"2026-01-16T00:00:00.000Z","101":"2025-12-01T00:00:00.000Z"}';
    await writeFile(test.runtime.stateFile, original);
    try {
      expect(await run(["node", "edstem", "threads", "100", "--since", "last", ...flags, "--json"], test.runtime)).toBe(0);
      expect(await readFile(test.runtime.stateFile, "utf8")).toBe(original);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["search", "limit", "page-cap", "upstream", "output"])("never advances the cursor on %s", async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "edstem-cursor-guard-"));
    const test = makeRuntime();
    test.runtime.stateFile = join(directory, "state.json");
    const original = '{"100":"2026-01-16T00:00:00.000Z"}';
    await writeFile(test.runtime.stateFile, original);
    if (mode === "upstream") test.fetch.mockRejectedValue(new Error("Offline"));
    if (mode === "output") test.runtime.writeOutput = async () => { throw new Error("Disk full"); };
    if (mode === "page-cap") test.fetch.mockImplementation(async () => new Response(JSON.stringify({
      threads: Array.from({ length: 100 }, (_, id) => ({ id, created_at: "2026-01-20T00:00:00Z" })),
    })));
    try {
      const args = mode === "search" ? ["search", "100", "Python"] : ["100"];
      if (mode === "limit") args.push("--limit", "1");
      if (mode === "page-cap") args.push("--limit", "2000");
      const code = await run(["node", "edstem", "threads", ...args, "--since", "last", "--json"], test.runtime);
      expect(code).toBe(mode === "upstream" || mode === "output" ? 1 : 0);
      expect(await readFile(test.runtime.stateFile, "utf8")).toBe(original);
      if (mode === "limit" || mode === "page-cap") expect(test.stderr.join("")).toContain("cursor unchanged");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("exports a forum with local attachments and resumes completed threads", async () => {
    const directory = await mkdtemp(join(tmpdir(), "edstem-export-"));
    const test = makeRuntime(200, false, fixture("user_info"), {}, {
      "/api/courses/100/threads": { threads: [{ id: 5001, number: 1, title: "Assignment 1 starter code" }] },
      "/api/threads/5001": fixture("thread_files"),
    });
    try {
      const args = ["node", "edstem", "threads", "export", "100", "--dest", directory, "--json"];
      expect(await run(args, test.runtime)).toBe(0);
      expect(JSON.parse(test.stdout.join(""))).toEqual({ dest: directory, threads: 1, skipped: 0, files: 3 });
      const markdown = await readFile(join(directory, "threads/0001-assignment-1-starter-code.md"), "utf8");
      expect(markdown).toContain("../files/0001/Workshop%20Slides.pdf");
      expect(markdown).toContain("../files/0001/Workshop%20Slides-3.pdf");
      expect(markdown).not.toContain("https://static.edusercontent.com");
      expect(await readFile(join(directory, "files/0001/Workshop Slides.pdf"), "utf8")).toBe("pdf-body");
      expect(await readFile(join(directory, "index.md"), "utf8")).toContain("threads/0001-assignment-1-starter-code.md");
      expect(JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"))).toMatchObject({ threadIds: [5001], unit: { id: 100 } });
      test.fetch.mockClear(); test.stdout.length = 0;
      expect(await run(args, test.runtime)).toBe(0);
      expect(JSON.parse(test.stdout.join(""))).toMatchObject({ threads: 0, skipped: 1, files: 0 });
      expect(test.fetch).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("exports beyond ten pages while applying unread filters and keeps remote links with --no-files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "edstem-export-pages-"));
    const test = makeRuntime();
    test.fetch.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/threads/1101") return new Response(JSON.stringify({
        thread: { id: 1101, number: 42, title: "Late match", course_id: 100,
          document: "[Download](https://static.edusercontent.com/files/example)",
          content: '<file filename="example.pdf" url="https://static.edusercontent.com/files/example"/>' },
      }));
      const offset = Number(url.searchParams.get("offset"));
      return new Response(JSON.stringify({ threads: offset < 1100
        ? Array.from({ length: 100 }, (_, index) => ({ id: offset + index + 1, is_seen: true }))
        : [{ id: 1101, number: 42, title: "Late match", is_seen: false }] }));
    });
    try {
      expect(await run(["node", "edstem", "threads", "export", "100", "--dest", directory, "--unread", "--no-files", "--json"], test.runtime)).toBe(0);
      expect(test.fetch).toHaveBeenCalledTimes(13);
      expect(await readFile(join(directory, "threads/0042-late-match.md"), "utf8")).toContain("[Download](https://static.edusercontent.com/files/example)");
      expect(JSON.parse(test.stdout.join(""))).toMatchObject({ threads: 1, files: 0 });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("resumes an interrupted export and uses --force to rewrite completed files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "edstem-export-resume-"));
    const test = makeRuntime(200, false, fixture("user_info"), {}, {
      "/api/courses/100/threads": { threads: [
        { id: 5001, number: 1, title: "First" }, { id: 5002, number: 2, title: "Second" },
      ] },
      "/api/threads/5001": fixture("thread_files"),
    });
    const normalFetch = test.fetch.getMockImplementation()!;
    test.fetch.mockImplementation(async (input, init) => {
      if (new URL(String(input)).pathname === "/api/threads/5002") throw new Error("Interrupted");
      return normalFetch(input, init);
    });
    try {
      const args = ["node", "edstem", "threads", "export", "100", "--dest", directory, "--json"];
      expect(await run(args, test.runtime)).toBe(1);
      const first = await readFile(join(directory, "threads/0001-first.md"), "utf8");
      test.fetch.mockImplementation(normalFetch); test.fetch.mockClear(); test.stdout.length = 0;
      expect(await run(args, test.runtime)).toBe(0);
      expect(JSON.parse(test.stdout.join(""))).toMatchObject({ threads: 1, skipped: 1, files: 0 });
      expect(test.fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
        "/api/courses/100/threads", "/api/threads/5002",
      ]);
      expect(await readFile(join(directory, "threads/0001-first.md"), "utf8")).toBe(first);
      test.stdout.length = 0;
      expect(await run([...args, "--force", "--limit", "1"], test.runtime)).toBe(0);
      expect(JSON.parse(test.stdout.join(""))).toMatchObject({ threads: 1, skipped: 0, files: 3 });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("rewrites reference and inline attachment links with safe local filenames", async () => {
    const directory = await mkdtemp(join(tmpdir(), "edstem-export-links-"));
    const url = "https://static.edusercontent.com/files/one";
    const test = makeRuntime(200, false, fixture("user_info"), {}, {
      "/api/courses/100/threads": { threads: [{ id: 5001, number: 1, title: "Links" }] },
      "/api/threads/5001": { thread: { id: 5001, number: 1,
        document: `[Inline](${url})\n\n[Reference][file]\n[file]: ${url} "Title"\n\n[Angle](<${url}> "Title")\n[angle]: <${url}>\n\n<${url}>`,
        content: `<file filename="report).pdf" url="${url}"/>` } },
    });
    const normalFetch = test.fetch.getMockImplementation()!;
    test.fetch.mockImplementation(async (input, init) => {
      if (new URL(String(input)).hostname.endsWith("edusercontent.com")) {
        return new Response("pdf", { headers: { "content-disposition": 'attachment; filename="report).pdf"' } });
      }
      return normalFetch(input, init);
    });
    try {
      expect(await run(["node", "edstem", "threads", "export", "100", "--dest", directory, "--json"], test.runtime)).toBe(0);
      const markdown = await readFile(join(directory, "threads/0001-links.md"), "utf8");
      expect(markdown).toContain("[Inline](../files/0001/report%29.pdf)");
      expect(markdown).toContain('[file]: ../files/0001/report%29.pdf "Title"');
      expect(markdown).toContain("[Attachment](../files/0001/report%29.pdf)");
      expect(markdown).toContain('[Angle](<../files/0001/report%29.pdf> "Title")');
      expect(markdown).toContain("[angle]: <../files/0001/report%29.pdf>");
      expect(markdown).not.toContain(url);
      expect(await readFile(join(directory, "files/0001/report).pdf"), "utf8")).toBe("pdf");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("uses the edstem command name", () => {
    expect(createProgram(makeRuntime().runtime).name()).toBe("edstem");
  });

  it("fetches user data without a separate verification request", async () => {
    const { fetch, runtime, stdout } = makeRuntime();

    expect(await run(["node", "edstem", "user", "--json"], runtime)).toBe(0);

    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      id: 12345,
      units: expect.arrayContaining([expect.objectContaining({ id: 100, code: "CS101" })]),
    });
  });

  it("infers list and show verbs and resolves all unit aliases", async () => {
    for (const noun of ["units", "courses", "projects"]) {
      const list = makeRuntime();
      expect(await run(["node", "edstem", noun], list.runtime)).toBe(0);
      expect(JSON.parse(list.stdout.join(""))).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 100, code: "CS101" })])
      );
    }

    const detail = makeRuntime();
    expect(await run(["node", "edstem", "threads", "show", "5001"], detail.runtime)).toBe(0);
    expect(JSON.parse(detail.stdout.join(""))).toHaveProperty("users.67890.name", "Bob TA");

    const interleaved = makeRuntime();
    expect(await run(["node", "edstem", "threads", "--limit", "1", "100"], interleaved.runtime)).toBe(0);
  });

  it("still accepts the pre-0.7.1 --max spelling, hidden from help", async () => {
    const { fetch, runtime } = makeRuntime();

    expect(await run(["node", "edstem", "threads", "--max", "1", "100"], runtime)).toBe(0);

    expect(new URL(String(fetch.mock.calls[0]?.[0])).searchParams.get("limit")).toBe("1");
    const help = makeRuntime();
    await run(["node", "edstem", "threads", "list", "--help"], help.runtime);
    expect(help.stdout.join("")).not.toContain("--max");
  });

  it("emits compact thread summaries and field selection", async () => {
    const { runtime, stdout } = makeRuntime();

    await run(["node", "edstem", "threads", "100", "--fields", "id,title"], runtime);

    expect(JSON.parse(stdout.join(""))).toEqual([
      { id: 5001, title: "How do I install Python?" },
      { id: 5002, title: "Helpful resources for HW1" },
    ]);
  });

  it("trims CLI thread filter values", async () => {
    const { runtime, stdout } = makeRuntime();

    expect(await run([
      "node", "edstem", "threads", "100", "--category", " General ", "--json",
    ], runtime)).toBe(0);

    expect(JSON.parse(stdout.join(""))).toEqual([
      expect.objectContaining({ id: 5001, category: "General" }),
    ]);
  });

  it("searches thread titles and bodies for every query word", async () => {
    const { runtime, stdout } = makeRuntime();

    expect(await run([
      "node", "edstem", "threads", "search", "100", "python", "MACOS", "--json",
    ], runtime)).toBe(0);

    expect(JSON.parse(stdout.join(""))).toEqual([
      expect.objectContaining({ id: 5001, title: "How do I install Python?" }),
    ]);
  });

  it("filters threads by --since and forwards --offset to Ed", async () => {
    const { fetch, runtime, stdout } = makeRuntime();

    expect(await run([
      "node", "edstem", "threads", "100", "--since", "2026-01-16", "--offset", "5", "--json",
    ], runtime)).toBe(0);

    expect(JSON.parse(stdout.join(""))).toEqual([
      expect.objectContaining({ id: 5002 }),
    ]);
    expect(new URL(String(fetch.mock.calls[0]?.[0])).searchParams.get("offset")).toBe("5");
  });

  it("rejects a --since value that is neither a timestamp nor an offset", async () => {
    const { runtime, stderr } = makeRuntime();

    expect(await run([
      "node", "edstem", "threads", "100", "--since", "last tuesday", "--json",
    ], runtime)).toBe(2);

    expect(JSON.parse(stderr.join(""))).toMatchObject({
      error: { code: "usage", message: expect.stringContaining('Invalid time value "last tuesday"') },
    });
  });

  it("accepts a course code without a separate lookup command", async () => {
    const { fetch, runtime, stdout } = makeRuntime();

    expect(await run(["node", "edstem", "threads", "CS101", "--limit", "1"], runtime)).toBe(0);

    expect(JSON.parse(stdout.join(""))).toEqual([
      expect.objectContaining({ id: 5001, courseId: 100 }),
      expect.objectContaining({ id: 5002, courseId: 100 }),
    ]);
    expect(fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/api/user",
      "/api/courses/100/threads",
    ]);
  });

  it("resolves course codes in course-local thread references", async () => {
    const { fetch, runtime, stdout } = makeRuntime();

    expect(await run(["node", "edstem", "threads", "show", "CS101#1"], runtime)).toBe(0);

    expect(JSON.parse(stdout.join(""))).toHaveProperty("id", 5001);
    expect(fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/api/user",
      "/api/courses/100/threads/1",
    ]);
  });

  it("maps the CLI lesson type option to the core filter", async () => {
    const { runtime, stdout } = makeRuntime();

    expect(await run([
      "node", "edstem", "lessons", "100", "--type", "general", "--json",
    ], runtime)).toBe(0);

    expect(JSON.parse(stdout.join(""))).toEqual([
      expect.objectContaining({ id: 7001, type: "general" }),
    ]);
  });

  it("lists only the user's own grades for a unit, read-only", async () => {
    const { fetch, runtime, stdout } = makeRuntime(200, false, fixture("user_info"), {}, {
      "/api/courses/100/lessons": {
        lessons: [
          { course_id: 100, id: 7001, kind: "attempt", module_id: 1, submitted_at: "2026-03-02T10:00:00.5+11:00", title: "Assignment 1", type: "general" },
          { course_id: 100, id: 7002, kind: "attempt", module_id: 1, submitted_at: null, title: "Assignment 2", type: "general" },
          { course_id: 100, id: 7003, kind: "content", module_id: 1, title: "Workshop", type: "general" },
        ],
        modules: [{ course_id: 100, id: 1, name: "Week 1" }],
      },
      "/api/lessons/7001/attempts/12345": {
        attempts: [{ id: 32, lesson_id: 7001, user_id: 12345, submitted_at: "2026-03-02T10:00:00.5+11:00" }],
        final_id: 32,
      },
      "/api/lessons/7001/marking_status": {
        attempt_result: { email: "alice@university.edu", mark: 7.5, name: "Alice Example", user_id: 12345 },
        lesson_markable_marking_status: [{ unmarked_user_ids: [999] }],
        slide_totals: { 10: 4, 11: 6 },
      },
      "/api/lessons/7002/attempts/12345": { attempts: [], final_id: null },
    });

    expect(await run(["node", "edstem", "grades", "100", "--json"], runtime)).toBe(0);

    expect(JSON.parse(stdout.join(""))).toEqual([
      { grade: 7.5, lessonId: 7001, max: 10, status: "graded", submittedAt: "2026-03-02T10:00:00+11:00", title: "Assignment 1" },
      { lessonId: 7002, status: "not_submitted", title: "Assignment 2" },
    ]);
    expect(stdout.join("")).not.toMatch(/alice|999/i);
    expect(fetch.mock.calls.every((call) => (call[1]?.method ?? "GET") === "GET")).toBe(true);
    expect(fetch.mock.calls.map((call) => new URL(String(call[0])).pathname)).not.toContain("/api/lessons/7003/attempts/12345");
  });

  it("accepts any number of query words without the list verb", async () => {
    const { runtime, stdout } = makeRuntime();

    expect(await run(["node", "edstem", "grades", "100", "a", "b", "c", "d", "e", "f", "g", "--json"], runtime)).toBe(0);
    expect(JSON.parse(stdout.join(""))).toEqual([]);
  });

  it("colours the grade statuses outside the shared vocabulary", async () => {
    vi.stubEnv("FORCE_COLOR", "1");
    vi.stubEnv("NO_COLOR", "");
    try {
      const { fetch, runtime, stdout } = makeRuntime(200, true, fixture("user_info"), {}, {
        "/api/courses/100/lessons": {
          lessons: [
            { course_id: 100, id: 7001, kind: "attempt", module_id: 1, submitted_at: "2026-03-02T10:00:00+11:00", title: "Assignment 1", type: "general" },
            { course_id: 100, id: 7002, kind: "attempt", module_id: 1, submitted_at: "2026-03-02T10:00:00+11:00", title: "Assignment 2", type: "general" },
          ],
          modules: [{ course_id: 100, id: 1, name: "Week 1" }],
        },
        "/api/lessons/7001/attempts/12345": {
          attempts: [{ id: 32, lesson_id: 7001, user_id: 12345, submitted_at: "2026-03-02T10:00:00+11:00" }],
          final_id: 32,
        },
        "/api/lessons/7002/attempts/12345": {
          attempts: [{ id: 33, lesson_id: 7002, user_id: 999, submitted_at: "2026-03-02T10:00:00+11:00" }],
          final_id: 33,
        },
      });
      const respond = fetch.getMockImplementation();
      fetch.mockImplementation(async (input, init) =>
        new URL(String(input)).pathname === "/api/lessons/7001/marking_status"
          ? new Response(JSON.stringify({ code: "results_unreleased", message: "Results are not released" }), { status: 403 })
          : respond!(input, init)
      );

      expect(await run(["node", "edstem", "grades", "100", "--table"], runtime)).toBe(0);

      const table = stdout.join("");
      expect(table).toContain("\u001b[33munreleased");
      expect(table).toContain("\u001b[31munavailable");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("narrows grades to lessons matching every query word", async () => {
    const { runtime, stdout } = makeRuntime(200, false, fixture("user_info"), {}, {
      "/api/courses/100/lessons": {
        lessons: [
          { course_id: 100, id: 7001, kind: "attempt", module_id: 1, title: "Assignment 1", type: "general" },
          { course_id: 100, id: 7002, kind: "attempt", module_id: 1, title: "Assignment 2", type: "general" },
        ],
        modules: [{ course_id: 100, id: 1, name: "Week 1" }],
      },
      "/api/lessons/7002/attempts/12345": { attempts: [], final_id: null },
    });

    expect(await run(["node", "edstem", "grades", "100", "assignment", "2", "--json"], runtime)).toBe(0);

    expect(JSON.parse(stdout.join(""))).toEqual([
      { lessonId: 7002, status: "not_submitted", title: "Assignment 2" },
    ]);
  });

  it("rejects ambiguous course codes before a progress mutation", async () => {
    const { fetch, runtime, stderr } = makeRuntime(200, false, duplicateCourseIdentity());

    expect(await run([
      "node", "edstem", "lessons", "mark-read", "CS101", "--all", "--yes", "--json",
    ], runtime)).toBe(2);

    expect(JSON.parse(stderr.join(""))).toMatchObject({
      error: { code: "usage", message: expect.stringContaining("is ambiguous") },
    });
    expect(fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/api/user",
    ]);
  });

  it("reports an unknown unit ID as not found", async () => {
    const { runtime, stderr } = makeRuntime();

    expect(await run(["node", "edstem", "units", "show", "999", "--json"], runtime)).toBe(4);
    expect(JSON.parse(stderr.join(""))).toMatchObject({
      error: { code: "not_found", message: expect.stringContaining("999") },
    });
  });

  it("keeps human-readable tables for TTY output", async () => {
    const { runtime, stdout } = makeRuntime(200, true);

    await run(["node", "edstem", "units"], runtime);

    expect(stdout.join("")).toContain("id");
    expect(stdout.join("")).toContain("CS101");
    expect(stdout.join("")).not.toMatch(/^\[/);
  });

  it("exports thread Markdown only through the read verb", async () => {
    const { fetch, runtime, stdout } = makeRuntime();

    expect(await run(["node", "edstem", "threads", "read", "5001"], runtime)).toBe(0);

    expect(stdout.join("")).toContain("# #1 How do I install Python?");
    expect(stdout.join("")).not.toMatch(/^"/);
    expect(fetch.mock.calls.map((call) => call[1]?.method)).toEqual(["GET"]);
  });

  it("exports lesson and slide Markdown through the read verb", async () => {
    const lesson = makeRuntime();

    expect(await run(["node", "edstem", "lessons", "read", "7001"], lesson.runtime)).toBe(0);
    expect(lesson.stdout.join("")).toContain("## Slides");
    expect(lesson.stdout.join("")).toContain("### 1. Workshop Slides");

    const slide = makeRuntime();

    expect(await run(["node", "edstem", "slides", "read", "10"], slide.runtime)).toBe(0);
    expect(slide.stdout.join("")).toContain("# Workshop Slides");
    expect(slide.stdout.join("")).toContain("- **Lesson ID:** 7001");
    expect(slide.stdout.join("")).toContain(
      "File: [Workshop Slides](https://static.edusercontent.com/files/slides)"
    );
    expect(slide.stdout.join("")).toContain("Bring the starter repository.");
    expect(slide.fetch.mock.calls.map((call) => call[1]?.method)).toEqual(["GET"]);
  });

  it("projects slide details instead of returning Ed's raw slide", async () => {
    const { runtime, stdout } = makeRuntime();

    expect(await run(["node", "edstem", "slides", "show", "10", "--json"], runtime)).toBe(0);

    const payload = JSON.parse(stdout.join(""));
    expect(payload).toMatchObject({
      content: expect.stringContaining("<document"),
      courseId: 100,
      id: 10,
      lessonId: 7001,
      type: "pdf",
    });
    expect(payload).not.toHaveProperty("isHidden");
  });

  it("lists and downloads lesson files", async () => {
    const listing = makeRuntime();

    expect(await run(["node", "edstem", "files", "list", "7001", "--json"], listing.runtime)).toBe(0);
    expect(JSON.parse(listing.stdout.join(""))).toEqual([
      expect.objectContaining({ filename: "Workshop Slides.pdf", slideId: 10 }),
    ]);

    const directory = await mkdtemp(join(tmpdir(), "edstem-cli-download-"));
    try {
      const download = makeRuntime();
      expect(await run([
        "node", "edstem", "files", "get", "7001", "--dest", directory, "--json",
      ], download.runtime)).toBe(0);
      expect(await readFile(join(directory, "Workshop Slides.pdf"), "utf8")).toBe("pdf-body");
      expect(JSON.parse(download.stdout.join(""))).toMatchObject({
        lessonId: 7001,
        downloads: [{ filename: "Workshop Slides.pdf", slideId: 10 }],
      });
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("reports a missing selected slide file", async () => {
    const { runtime, stderr } = makeRuntime();

    expect(await run([
      "node", "edstem", "files", "get", "7001", "--slide", "99", "--json",
    ], runtime)).toBe(4);
    expect(JSON.parse(stderr.join(""))).toMatchObject({
      error: { code: "not_found", message: expect.stringContaining("slide 99") },
    });
  });

  it("downloads a slide when the lesson outline shares its URL", async () => {
    const directory = await mkdtemp(join(tmpdir(), "edstem-cli-shared-download-"));
    try {
      const { runtime, stdout } = makeRuntime();

      expect(await run([
        "node", "edstem", "files", "get", "7002", "--slide", "11",
        "--dest", directory, "--json",
      ], runtime)).toBe(0);

      expect(JSON.parse(stdout.join(""))).toMatchObject({
        lessonId: 7002,
        downloads: [{ slideId: 11 }],
      });
      expect(await readFile(join(directory, "Workshop Slides.pdf"), "utf8")).toBe("pdf-body");
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("lists and downloads thread files", async () => {
    const threadFiles = { "/api/courses/100/threads/1": fixture("thread_files") };
    const listing = makeRuntime(200, false, fixture("user_info"), {}, threadFiles);

    expect(await run(["node", "edstem", "files", "list", "thread:100#1", "--json"], listing.runtime))
      .toBe(0);
    expect(JSON.parse(listing.stdout.join(""))).toEqual([
      expect.objectContaining({ filename: "starter.zip", source: "thread", threadId: 5001 }),
      expect.objectContaining({ filename: "solution.pdf", commentId: 9001, source: "comment" }),
      expect.objectContaining({ filename: "notes.txt", commentId: 9010 }),
    ]);

    const directory = await mkdtemp(join(tmpdir(), "edstem-cli-thread-download-"));
    try {
      const download = makeRuntime(200, false, fixture("user_info"), {}, {
        "/api/threads/5001": fixture("thread_files"),
      });
      expect(await run([
        "node", "edstem", "files", "get", "thread:5001", "--dest", directory, "--json",
      ], download.runtime)).toBe(0);
      expect(JSON.parse(download.stdout.join(""))).toMatchObject({
        threadId: 5001,
        downloads: [
          { filename: "Workshop Slides.pdf" },
          { filename: "Workshop Slides-2.pdf" },
          { filename: "Workshop Slides-3.pdf" },
        ],
      });
      expect(await readFile(join(directory, "Workshop Slides.pdf"), "utf8")).toBe("pdf-body");
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("rejects --slide for thread targets", async () => {
    const { runtime, stderr } = makeRuntime();

    expect(await run([
      "node", "edstem", "files", "get", "thread:5001", "--slide", "10", "--json",
    ], runtime)).toBe(2);
    expect(JSON.parse(stderr.join(""))).toMatchObject({
      error: { code: "usage", message: expect.stringContaining("--slide") },
    });
  });

  it("renders structured auth errors with the shared contract", async () => {
    const { runtime, stderr } = makeRuntime(401);

    expect(await run(["node", "edstem", "user", "--json"], runtime)).toBe(3);

    expect(JSON.parse(stderr.join(""))).toEqual({
      error: {
        code: "auth",
        message: "Authentication failed (HTTP 401). Check your Ed API token.",
      },
      exit_code: 3,
      ok: false,
    });
  });

  it("returns usage exit 2 for unknown commands and writes one error", async () => {
    const { runtime, stderr, stdout } = makeRuntime();

    expect(await run(["node", "edstem", "bogus", "--json"], runtime)).toBe(2);

    expect(stdout).toEqual([]);
    expect(stderr).toHaveLength(1);
    expect(JSON.parse(stderr.join(""))).toMatchObject({ error: { code: "usage" }, exit_code: 2 });
  });

  it("treats help and version as successful control flow", async () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await run(["node", "edstem", "--help"], makeRuntime().runtime)).toBe(0);
      expect(await run(["node", "edstem", "-V"], makeRuntime().runtime)).toBe(0);
      expect(await run(["node", "edstem", "help", "threads"], makeRuntime().runtime)).toBe(0);
      expect(write).toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it("describes the normalized command tree", async () => {
    const { runtime, stdout } = makeRuntime();

    expect(await run(["node", "edstem", "commands", "--json"], runtime)).toBe(0);

    const metadata = JSON.parse(stdout.join(""));
    const commands = metadata.commands.flatMap((command: { commands: unknown[] }) => command.commands);
    expect(commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ verb: "mark-read", mutating: true }),
      expect.objectContaining({ verb: "submit", mutating: true }),
    ]));
    expect(commands.map((command: { verb?: string }) => command.verb).filter(Boolean)).not.toEqual(
      expect.arrayContaining(["questions", "responses", "quiz", "answer"])
    );
  });

  it("rejects non-interactive mutations unless confirmed", async () => {
    const { fetch, runtime, stderr } = makeRuntime();

    expect(await run(["node", "edstem", "lessons", "mark-read", "100", "--all"], runtime)).toBe(2);

    expect(fetch).not.toHaveBeenCalled();
    expect(stderr.join("")).toContain("--yes");
  });

  it("supports dry-run without issuing an upstream request", async () => {
    const { fetch, runtime } = makeRuntime();

    expect(await run([
      "node", "edstem", "slides", "submit", "12", "--question", "15", "--choice", "2", "--dry-run",
    ], runtime)).toBe(0);

    expect(fetch).not.toHaveBeenCalled();
  });

  it("checks the question's choices before saving a slide answer", async () => {
    const questions = {
      "/api/lessons/slides/12/questions": {
        questions: [
          { id: 15, index: 0, lesson_slide_id: 12, data: { type: "multiple-choice", content: "2+2?", answers: ["3", "4"] } },
          { id: 16, index: 1, lesson_slide_id: 12, data: { type: "custom", content: "Pick", template: "<ed-question/>" } },
        ],
      },
      "/api/lessons/slides/questions/15/responses": { correct: true, slide_completed: false },
    };
    const submit = (args: string[]) => {
      const harness = makeRuntime(200, false, fixture("user_info"), {}, questions);
      return run(["node", "edstem", "slides", "submit", "12", ...args, "--yes", "--json"], harness.runtime)
        .then((code) => ({ code, ...harness }));
    };
    const methods = (fetch: ReturnType<typeof vi.fn<FetchLike>>) =>
      fetch.mock.calls.map(([, init]) => init?.method ?? "GET");

    const saved = await submit(["--question", "15", "--choice", "2"]);
    expect(saved.code).toBe(0);
    expect(methods(saved.fetch)).toEqual(["GET", "POST"]);
    expect(saved.fetch.mock.calls.at(-1)?.[1]?.body).toBe("[1]");

    const custom = await submit(["--question", "16", "--choice", "1"]);
    expect(custom.code).toBe(2);
    expect(methods(custom.fetch)).toEqual(["GET"]);
    expect(JSON.parse(custom.stderr.join(""))).toMatchObject({
      error: { code: "usage", message: expect.stringContaining("has no choices") },
    });

    const range = await submit(["--question", "15", "--choice", "3"]);
    expect(range.code).toBe(2);
    expect(methods(range.fetch)).toEqual(["GET"]);

    const foreign = await submit(["--question", "99", "--choice", "1"]);
    expect(foreign.code).toBe(2);
    expect(methods(foreign.fetch)).toEqual(["GET"]);
  });

  it("prints the thread plan and generated Ed XML without posting on a dry run", async () => {
    const { fetch, runtime, stderr } = makeRuntime();
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    try {
      expect(await run([
        "node", "edstem", "threads", "send", "100",
        "--title", "Install Python", "--body", "Help **me**", "--dry-run",
      ], runtime)).toBe(0);
      expect(write.mock.calls.map(([text]) => String(text)).join("")).toContain(
        'Post a question "Install Python" in unit 100.'
      );
    } finally {
      write.mockRestore();
    }

    expect(stderr.join("")).toContain(
      '<document version="2.0"><paragraph>Help <bold>me</bold></paragraph></document>'
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("posts a thread with --yes and prints the created thread", async () => {
    const { fetch, runtime, stdout } = makeRuntime();

    expect(await run([
      "node", "edstem", "threads", "send", "CS101", "--title", "Install Python",
      "--body", "Help", "--category", "General", "--private", "--yes", "--json",
    ], runtime)).toBe(0);

    expect(JSON.parse(stdout.join(""))).toMatchObject({ id: 5100, number: 44, title: "New thread" });
    const [url, init] = fetch.mock.calls.at(-1) ?? [];
    expect(new URL(String(url)).pathname).toBe("/api/courses/100/threads");
    expect(JSON.parse(String(init?.body)).thread).toMatchObject({
      category: "General",
      content: '<document version="2.0"><paragraph>Help</paragraph></document>',
      is_private: true,
      title: "Install Python",
      type: "question",
    });
  });

  it("defaults the reply kind to the thread type and targets a comment with --to", async () => {
    const answer = makeRuntime();
    expect(await run([
      "node", "edstem", "replies", "send", "5001", "--body", "Try brew.", "--yes", "--json",
    ], answer.runtime)).toBe(0);
    expect(JSON.parse(answer.stdout.join(""))).toMatchObject({ id: 9100, threadId: 5001 });
    expect(JSON.parse(String(answer.fetch.mock.calls.at(-1)?.[1]?.body)).comment).toMatchObject({
      content: '<document version="2.0"><paragraph>Try brew.</paragraph></document>',
      type: "answer",
    });

    const discussion = makeRuntime();
    expect(await run([
      "node", "edstem", "replies", "send", "5002", "--body", "Agreed.", "--yes", "--json",
    ], discussion.runtime)).toBe(0);
    expect(JSON.parse(String(discussion.fetch.mock.calls.at(-1)?.[1]?.body)).comment.type).toBe("comment");

    const nested = makeRuntime();
    expect(await run([
      "node", "edstem", "replies", "send", "5001", "--to", "9001",
      "--as", "comment", "--body", "Thanks.", "--yes", "--json",
    ], nested.runtime)).toBe(0);
    expect(JSON.parse(nested.stdout.join(""))).toMatchObject({ id: 9102, threadId: 5001 });
    expect(nested.fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/api/threads/5001",
      "/api/comments/9001/comments",
    ]);
  });

  it("accepts a nested comment target but rejects one from another thread", async () => {
    const deep = makeRuntime();
    expect(await run([
      "node", "edstem", "replies", "send", "5001", "--to", "9010",
      "--body", "Same here.", "--yes", "--json",
    ], deep.runtime)).toBe(0);
    expect(JSON.parse(deep.stdout.join(""))).toMatchObject({ id: 9103, threadId: 5001 });

    const foreign = makeRuntime();
    expect(await run([
      "node", "edstem", "replies", "send", "5001", "--to", "4242",
      "--body", "Same here.", "--yes", "--json",
    ], foreign.runtime)).toBe(2);
    expect(JSON.parse(foreign.stderr.join(""))).toMatchObject({
      error: {
        code: "usage",
        message: "Comment 4242 does not belong to thread 5001.",
      },
    });
    expect(foreign.fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);

    const dryRun = makeRuntime();
    expect(await run([
      "node", "edstem", "replies", "send", "5001", "--to", "4242",
      "--body", "Same here.", "--dry-run", "--json",
    ], dryRun.runtime)).toBe(2);
    expect(dryRun.fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
  });

  it("requires exactly one body source before posting", async () => {
    const { fetch, runtime, stderr } = makeRuntime();

    expect(await run([
      "node", "edstem", "threads", "send", "100", "--title", "Hi", "--yes", "--json",
    ], runtime)).toBe(2);

    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.parse(stderr.join(""))).toMatchObject({
      error: { code: "usage", message: expect.stringContaining("--body") },
    });
  });

  it("validates mutation syntax before confirmation or authentication", async () => {
    const { fetch, runtime, stderr } = makeRuntime();

    expect(await run([
      "node", "edstem", "slides", "submit", "12", "--choice", "2", "--dry-run", "--json",
    ], runtime)).toBe(2);

    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.parse(stderr.join(""))).toMatchObject({ error: { code: "usage" } });
  });

  it("requires a choice when submitting an answer for a question", async () => {
    const { fetch, runtime, stderr } = makeRuntime();

    expect(await run([
      "node", "edstem", "slides", "submit", "12", "--question", "15", "--dry-run", "--json",
    ], runtime)).toBe(2);

    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.parse(stderr.join(""))).toMatchObject({
      error: { code: "usage", message: "--question requires at least one --choice." },
    });
  });

  it("refuses to mark every lesson as read without queries or --all", async () => {
    const { fetch, runtime, stderr } = makeRuntime();

    expect(await run([
      "node", "edstem", "lessons", "mark-read", "100", "--dry-run", "--json",
    ], runtime)).toBe(2);

    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.parse(stderr.join(""))).toMatchObject({
      error: { code: "usage", message: expect.stringContaining("--all") },
    });
  });

  it("marks every lesson as read with --all", async () => {
    const { runtime, stdout } = makeRuntime();

    expect(await run([
      "node", "edstem", "lessons", "mark-read", "100", "--all", "--yes", "--json",
    ], runtime)).toBe(0);

    expect(JSON.parse(stdout.join(""))).toEqual([
      expect.objectContaining({ id: 7001, completedSlides: 1, success: true }),
      expect.objectContaining({ id: 7002, completedSlides: 1, success: true }),
    ]);
  });

  it("announces the full unit in the --all plan", async () => {
    const { runtime } = makeRuntime();
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await run([
        "node", "edstem", "lessons", "mark-read", "100", "--all", "--dry-run",
      ], runtime)).toBe(0);

      expect(write).toHaveBeenCalledWith("Mark ALL lessons as read in unit 100.\n");
    } finally {
      write.mockRestore();
    }
  });

  it("names the argument in validation errors", async () => {
    const lesson = makeRuntime();
    expect(await run(["node", "edstem", "lessons", "show", "abc", "--json"], lesson.runtime)).toBe(2);
    expect(JSON.parse(lesson.stderr.join(""))).toMatchObject({
      error: { code: "usage", message: "<lesson> must be a positive integer." },
    });

    const delay = makeRuntime();
    expect(await run([
      "node", "edstem", "lessons", "mark-read", "100", "--all", "--delay=-1", "--json",
    ], delay.runtime)).toBe(2);
    expect(JSON.parse(delay.stderr.join(""))).toMatchObject({
      error: { code: "usage", message: "--delay must be greater than or equal to 0." },
    });

    const choice = makeRuntime();
    expect(await run([
      "node", "edstem", "slides", "submit", "12", "--question", "15", "--choice", "0", "--json",
    ], choice.runtime)).toBe(2);
    expect(JSON.parse(choice.stderr.join(""))).toMatchObject({
      error: { code: "usage", message: "--choice must be a positive integer." },
    });
  });
});

describe("auth commands", () => {
  afterEach(() => vi.unstubAllEnvs());

  async function tokenPath(prefix: string): Promise<string> {
    return join(await mkdtemp(join(tmpdir(), prefix)), "config", "token");
  }

  it("saves and verifies a token read from stdin", async () => {
    vi.stubEnv("EDSTEM_TOKEN", undefined);
    const tokenFile = await tokenPath("edstem-login-");
    const { fetch, runtime, stderr, stdout } = makeRuntime(200, false, fixture("user_info"), {
      stdinLine: "stdin-token",
      tokenFile,
    });
    try {
      expect(await run(["node", "edstem", "auth", "login", "--region", "au", "--token-stdin", "--json"], runtime)).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }

    expect(JSON.parse(stdout.join(""))).toMatchObject({
      authenticated: true,
      tokenFile,
      user: { id: 12345, name: "Alice Student" },
    });
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: "Bearer stdin-token",
    });
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "stdin-token", region: "au" });
    expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
    expect(stderr).toEqual([]);
  });

  it("warns when EDSTEM_TOKEN shadows the saved token", async () => {
    const tokenFile = await tokenPath("edstem-login-env-");
    const { runtime, stderr } = makeRuntime(200, false, fixture("user_info"), {
      stdinLine: "stdin-token",
      tokenFile,
    });

    vi.stubEnv("EDSTEM_TOKEN", "env-token");
    try {
      expect(await run(["node", "edstem", "auth", "login", "--region", "au", "--token-stdin", "--json"], runtime)).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }

    expect(stderr.join("")).toContain("EDSTEM_TOKEN is set and takes precedence over the saved token for later commands");
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "stdin-token", region: "au" });
  });

  it("warns about all environment overrides before verifying without printing their values", async () => {
    const tokenFile = await tokenPath("edstem-overrides-");
    const { fetch, runtime, stderr } = makeRuntime(200, false, fixture("user_info"), { tokenFile, stdinLine: "new-token" });
    vi.stubEnv("EDSTEM_TOKEN", "secret-token-value");
    vi.stubEnv("EDSTEM_REGION", "au");
    vi.stubEnv("EDSTEM_BASE_URL", "https://proxy.example/api/?secret=value");
    const write = vi.spyOn(runtime, "writeStderr");
    expect(await run(["node", "edstem", "auth", "login", "--region", "eu", "--token-stdin", "--json"], runtime)).toBe(0);
    expect(write.mock.invocationCallOrder.at(-1)).toBeLessThan(fetch.mock.invocationCallOrder[0]!);
    expect(stderr.join("")).toContain("EDSTEM_TOKEN is set and takes precedence over the saved token");
    expect(stderr.join("")).toContain("EDSTEM_REGION is set and overrides the saved region");
    expect(stderr.join("")).toContain("EDSTEM_BASE_URL is set and overrides the API endpoint for verification and later commands");
    expect(stderr.join("")).not.toContain("secret-token-value");
    expect(stderr.join("")).not.toContain("secret=value");
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "new-token", region: "eu" });
  });

  it("does not warn when no override is set", async () => {
    for (const name of ["EDSTEM_TOKEN", "EDSTEM_REGION", "EDSTEM_BASE_URL"]) vi.stubEnv(name, "");
    const { runtime, stderr } = makeRuntime(200, false, fixture("user_info"), {
      stdinLine: "stdin-token", tokenFile: await tokenPath("edstem-no-overrides-"),
    });
    expect(await run(["node", "edstem", "auth", "login", "--region", "au", "--token-stdin", "--json"], runtime)).toBe(0);
    expect(stderr).toEqual([]);
  });

  it.each(["au", "us", "eu"] as const)("verifies and saves a %s login at the selected endpoint", async (region) => {
    const tokenFile = await tokenPath("edstem-region-login-");
    const { fetch, runtime, stdout } = makeRuntime(200, false, fixture("user_info"), {
      stdinLine: "regional-token", tokenFile,
    });
    expect(await run(["node", "edstem", "auth", "login", "--region", region, "--token-stdin", "--json"], runtime)).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toBe(`${ED_REGIONS[region].apiBaseUrl}user`);
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "regional-token", region });
    expect(JSON.parse(stdout.join(""))).toMatchObject({ authenticated: true, region });
    expect(stdout.join("")).not.toContain("regional-token");
  });

  // Fake Ed deployments: a token is accepted only by the regions in `accepting`, which a test may change mid-flight.
  function regionalRuntime(accepting: EdRegion[], options: { stdinLine?: string; tokenFile: string }) {
    const base = makeRuntime(200, false, fixture("user_info"), options);
    const fetch = vi.fn<FetchLike>(async (input) => {
      const host = new URL(String(input)).host;
      const accepted = accepting.some((region) => new URL(ED_REGIONS[region].apiBaseUrl).host === host);
      return new Response(JSON.stringify(accepted ? fixture("user_info") : { code: "bad_token" }), { status: accepted ? 200 : 401 });
    });
    base.runtime.createClientForToken = async (token, region) =>
      new EdClient({ apiBaseUrl: ED_REGIONS[region].apiBaseUrl, fetch, maxRetries: 0, token });
    return { ...base, fetch };
  }

  function pickerUi(region: EdRegion, accepting: EdRegion[], token = "picked-token") {
    const select = vi.fn(async () => {
      accepting.splice(0, accepting.length, region);
      return region;
    });
    const password = vi.fn().mockResolvedValue(token);
    const note = vi.fn();
    return { select, password, note, ui: { ...createUi({ interactive: false }), interactive: true, select: select as never, password, note } };
  }

  it.each(["au", "us", "eu"] as const)("detects the %s region from the token and saves it", async (region) => {
    vi.stubEnv("EDSTEM_REGION", "");
    const tokenFile = await tokenPath("edstem-detect-");
    const { fetch, runtime, stdout } = regionalRuntime([region], { stdinLine: "detected-token", tokenFile });
    expect(await run(["node", "edstem", "auth", "login", "--token-stdin", "--json"], runtime)).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "detected-token", region });
    expect(JSON.parse(stdout.join(""))).toMatchObject({ authenticated: true, region });
  });

  it("does not ask for a region when detection finds one", async () => {
    vi.stubEnv("EDSTEM_REGION", "");
    const tokenFile = await tokenPath("edstem-detect-quiet-");
    const accepting: EdRegion[] = ["us"];
    const { runtime } = regionalRuntime(accepting, { tokenFile });
    runtime.interactive = true;
    const { select, password, ui } = pickerUi("eu", accepting);
    await createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--json"]);
    expect(password).toHaveBeenCalledOnce();
    expect(select).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "picked-token", region: "us" });
  });

  it.each([
    ["no region accepts the token", [] as EdRegion[]],
    ["more than one region accepts the token", ["au", "us"] as EdRegion[]],
  ])("asks for --region without a terminal when %s", async (_name, accepting) => {
    vi.stubEnv("EDSTEM_REGION", "");
    const tokenFile = await tokenPath("edstem-detect-script-");
    const { runtime, stderr } = regionalRuntime(accepting, { stdinLine: "script-token", tokenFile });
    expect(await run(["node", "edstem", "auth", "login", "--token-stdin", "--json"], runtime)).toBe(3);
    expect(JSON.parse(stderr.join(""))).toMatchObject({ error: { code: "auth", message: expect.stringContaining("--region") } });
    await expect(readFile(tokenFile, "utf8")).rejects.toThrow();
  });

  it("falls back to a manual pick in a terminal when more than one region accepts the token", async () => {
    vi.stubEnv("EDSTEM_REGION", "");
    const tokenFile = await tokenPath("edstem-region-picker-");
    const accepting: EdRegion[] = ["au", "us"];
    const { runtime } = regionalRuntime(accepting, { tokenFile });
    runtime.interactive = true;
    const { select, password, ui } = pickerUi("us", accepting);
    await createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--json"]);
    expect(select).toHaveBeenCalledWith("Which Ed region?", [
      { value: "au", label: "Australia (AU)", hint: ED_REGIONS.au.apiBaseUrl },
      { value: "us", label: "United States (US)", hint: ED_REGIONS.us.apiBaseUrl },
      { value: "eu", label: "Europe (EU)", hint: ED_REGIONS.eu.apiBaseUrl },
    ]);
    expect(password.mock.invocationCallOrder[0]).toBeLessThan(select.mock.invocationCallOrder[0]!);
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "picked-token", region: "us" });
  });

  it("falls back to a manual pick in a terminal when no region accepts the token", async () => {
    vi.stubEnv("EDSTEM_REGION", "");
    const tokenFile = await tokenPath("edstem-region-none-");
    const accepting: EdRegion[] = [];
    const { fetch, runtime } = regionalRuntime(accepting, { tokenFile });
    runtime.interactive = true;
    const { select, ui } = pickerUi("eu", accepting);
    await createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--json"]);
    expect(select).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "picked-token", region: "eu" });
  });

  it("links the AU token page and names the other hosts until the region is known", async () => {
    vi.stubEnv("EDSTEM_REGION", "");
    const accepting: EdRegion[] = ["us"];
    const { runtime } = regionalRuntime(accepting, { tokenFile: await tokenPath("edstem-note-generic-") });
    runtime.interactive = true;
    const { note, ui } = pickerUi("us", accepting);
    await createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--json"]);
    expect(note.mock.calls[0]![0]).toContain(`${ED_REGIONS.au.tokenUrl} (US or EU: us.edstem.org or eu.edstem.org)`);
  });

  it("links only the token page of an explicit region", async () => {
    vi.stubEnv("EDSTEM_REGION", "");
    const accepting: EdRegion[] = ["eu"];
    const { runtime } = regionalRuntime(accepting, { tokenFile: await tokenPath("edstem-note-region-") });
    runtime.interactive = true;
    const { note, ui } = pickerUi("eu", accepting);
    await createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--region", "eu", "--json"]);
    expect(note.mock.calls[0]![0]).toContain(`Create one at ${ED_REGIONS.eu.tokenUrl} and paste`);
    expect(note.mock.calls[0]![0]).not.toContain("us.edstem.org");
  });

  function recoveryUi(selected: string[], tokens: string[]) {
    const spin = { start: vi.fn(), stop: vi.fn(), error: vi.fn(), message: vi.fn(), clear: vi.fn() };
    const select = vi.fn(async () => {
      if (!selected.length) throw new Error("Unexpected select prompt");
      return selected.shift()!;
    });
    const password = vi.fn(async () => tokens.shift() ?? "");
    const warn = vi.fn();
    return {
      password, select, spin, warn,
      ui: { ...createUi({ interactive: false }), interactive: true, password, select: select as never, note: vi.fn(), info: vi.fn(), warn, spinner: () => spin },
    };
  }

  const menuValues = (select: ReturnType<typeof recoveryUi>["select"]) =>
    (select.mock.calls[0] as unknown as [string, Array<{ value: string }>])[1].map((choice) => choice.value);

  it.each([
    ["auth", ["token", "region", "cancel"], "Ed did not accept this token in EU. Check the token and region."],
    ["network", ["retry", "token", "region", "cancel"], "Could not reach Ed. Check your connection; the token has not been rejected."],
    ["upstream", ["retry", "token", "region", "cancel"], "Ed could not complete verification. The token has not been verified."],
  ])("offers the right recovery menu after a %s failure", async (kind, offered, message) => {
    vi.stubEnv("EDSTEM_REGION", "");
    const { fetch, runtime } = makeRuntime(200, false, fixture("user_info"), { tokenFile: await tokenPath("edstem-menu-") });
    if (kind === "auth") fetch.mockResolvedValueOnce(new Response('{"code":"bad_token"}', { status: 401 }));
    else if (kind === "network") fetch.mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));
    else fetch.mockResolvedValueOnce(new Response("{}", { status: 500 }));
    runtime.interactive = true;
    const { select, spin, ui } = recoveryUi(["cancel"], ["picked-token"]);
    await expect(createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--region", "eu", "--json"]))
      .rejects.toMatchObject({ code: "cancelled", message: "Login cancelled." });
    expect(menuValues(select)).toEqual(offered);
    expect(spin.error).toHaveBeenCalledExactlyOnceWith(message);
  });

  it.each(["network", "upstream"])("retries a %s failure without asking for the token again", async (kind) => {
    vi.stubEnv("EDSTEM_REGION", "");
    const tokenFile = await tokenPath("edstem-retry-");
    const { fetch, runtime, stdout } = makeRuntime(200, false, fixture("user_info"), { tokenFile });
    if (kind === "network") fetch.mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));
    else fetch.mockResolvedValueOnce(new Response("{}", { status: 500 }));
    runtime.interactive = true;
    const { password, ui } = recoveryUi(["retry"], ["picked-token"]);
    await createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--region", "eu", "--json"]);
    expect(password).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([, init]) => (init?.headers as Record<string, string>).Authorization))
      .toEqual(["Bearer picked-token", "Bearer picked-token"]);
    expect(runtime.openTokenPage).toHaveBeenCalledOnce();
    expect(JSON.parse(stdout.join(""))).toMatchObject({ authenticated: true, region: "eu" });
  });

  it("keeps the token and does not reopen the token page when another region is chosen", async () => {
    vi.stubEnv("EDSTEM_REGION", "");
    const tokenFile = await tokenPath("edstem-other-region-");
    const accepting: EdRegion[] = ["us"];
    const { fetch, runtime } = regionalRuntime(accepting, { tokenFile });
    runtime.interactive = true;
    const { password, ui } = recoveryUi(["region", "us"], ["picked-token"]);
    await createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--region", "au", "--json"]);
    expect(password).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([`${ED_REGIONS.au.apiBaseUrl}user`, `${ED_REGIONS.us.apiBaseUrl}user`]);
    expect(fetch.mock.calls.map(([, init]) => (init?.headers as Record<string, string>).Authorization))
      .toEqual(["Bearer picked-token", "Bearer picked-token"]);
    expect(runtime.openTokenPage).toHaveBeenCalledExactlyOnceWith("au");
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "picked-token", region: "us" });
  });

  it("asks for a different token and keeps using an explicit region", async () => {
    vi.stubEnv("EDSTEM_REGION", "eu");
    const tokenFile = await tokenPath("edstem-other-token-explicit-");
    const accepting: EdRegion[] = [];
    const { fetch, runtime } = regionalRuntime(accepting, { tokenFile });
    runtime.interactive = true;
    const { password, select, ui } = recoveryUi(["token"], ["bad-token", "new-token"]);
    select.mockImplementationOnce(async () => {
      accepting.push("eu");
      return "token";
    });
    await createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--json"]);
    expect(password).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([`${ED_REGIONS.eu.apiBaseUrl}user`, `${ED_REGIONS.eu.apiBaseUrl}user`]);
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "new-token", region: "eu" });
  });

  it("detects the region again for a different token", async () => {
    vi.stubEnv("EDSTEM_REGION", "");
    const tokenFile = await tokenPath("edstem-other-token-detect-");
    const accepting: EdRegion[] = [];
    const { fetch, runtime } = regionalRuntime(accepting, { tokenFile });
    runtime.interactive = true;
    const { password, select, ui } = recoveryUi([], ["bad-token", "new-token"]);
    // Detection finds nothing, so the person picks eu and is rejected; Ed then learns the new token.
    const answers = ["eu", "token"];
    select.mockImplementation(async () => {
      const answer = answers.shift()!;
      if (answer === "token") accepting.push("us");
      return answer;
    });
    await createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--json"]);
    expect(password).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(7);
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "new-token", region: "us" });
  });

  it("asks again when nothing was pasted", async () => {
    vi.stubEnv("EDSTEM_REGION", "");
    const tokenFile = await tokenPath("edstem-empty-paste-");
    const { runtime } = makeRuntime(200, false, fixture("user_info"), { tokenFile });
    runtime.interactive = true;
    const { password, ui, warn } = recoveryUi([], ["", "picked-token"]);
    await createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--region", "eu", "--json"]);
    expect(password).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledExactlyOnceWith("Nothing was pasted.");
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "picked-token", region: "eu" });
  });

  it("preserves saved credentials when recovery is cancelled", async () => {
    vi.stubEnv("EDSTEM_REGION", "");
    const tokenFile = await tokenPath("edstem-cancel-recovery-");
    await writeTokenFile(tokenFile);
    const { runtime, stdout } = makeRuntime(401, false, fixture("user_info"), { tokenFile });
    runtime.interactive = true;
    const { ui } = recoveryUi(["cancel"], ["bad-token"]);
    await expect(createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--region", "eu", "--json"]))
      .rejects.toMatchObject({ code: "cancelled" });
    expect(await readFile(tokenFile, "utf8")).toBe("saved-token\n");
    expect(stdout).toEqual([]);
  });

  it.each(["menu", "region"])("never swallows a cancelled %s prompt into the recovery loop", async (prompt) => {
    vi.stubEnv("EDSTEM_REGION", "");
    const { runtime } = makeRuntime(401, false, fixture("user_info"), { tokenFile: await tokenPath("edstem-cancelled-prompt-") });
    runtime.interactive = true;
    const { password, select, ui } = recoveryUi([], ["bad-token"]);
    const cancelled = new CliError("cancelled", "Cancelled.");
    if (prompt === "menu") select.mockRejectedValueOnce(cancelled);
    else select.mockResolvedValueOnce("region").mockRejectedValueOnce(cancelled);
    await expect(createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--region", "eu", "--json"]))
      .rejects.toBe(cancelled);
    expect(password).toHaveBeenCalledOnce();
  });

  it("rethrows errors that are not about the token or the connection", async () => {
    vi.stubEnv("EDSTEM_REGION", "");
    const { runtime } = makeRuntime();
    runtime.interactive = true;
    runtime.createClientForToken = vi.fn().mockRejectedValue(new CliError("config", "Invalid local config"));
    const { password, select, spin, ui } = recoveryUi([], ["picked-token"]);
    await expect(createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--region", "eu", "--json"]))
      .rejects.toMatchObject({ code: "config" });
    expect(select).not.toHaveBeenCalled();
    expect(password).toHaveBeenCalledOnce();
    expect(spin.error).toHaveBeenCalledExactlyOnceWith("Could not verify the token.");
  });

  it("fails promptly on a network error with stdin input and preserves existing credentials", async () => {
    vi.stubEnv("EDSTEM_REGION", "");
    const tokenFile = await tokenPath("edstem-stdin-network-");
    await writeTokenFile(tokenFile);
    const { runtime, fetch, stderr } = makeRuntime(200, false, fixture("user_info"), { tokenFile, stdinLine: "new-token" });
    fetch.mockRejectedValueOnce(new Error("Connection refused"));
    expect(await run(["node", "edstem", "auth", "login", "--region", "us", "--token-stdin", "--json"], runtime)).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stderr.join(""))).toMatchObject({ error: { code: "network" } });
    expect(await readFile(tokenFile, "utf8")).toBe("saved-token\n");
  });

  it("opens the AU token page before the token is pasted when no region is known", async () => {
    vi.stubEnv("EDSTEM_REGION", "");
    const accepting: EdRegion[] = ["us"];
    const { runtime } = regionalRuntime(accepting, { tokenFile: await tokenPath("edstem-open-default-") });
    runtime.interactive = true;
    const { password, ui } = pickerUi("us", accepting);
    await createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", "--json"]);
    expect(runtime.openTokenPage).toHaveBeenCalledOnce();
    expect(runtime.openTokenPage).toHaveBeenCalledWith("au");
    expect(vi.mocked(runtime.openTokenPage).mock.invocationCallOrder[0]).toBeLessThan(password.mock.invocationCallOrder[0]!);
  });

  it.each([
    ["--region", ["--region", "eu"], "", "eu"],
    ["EDSTEM_REGION", [], "us", "us"],
  ] as const)("opens the token page of the explicit region from %s", async (_source, args, environment, region) => {
    vi.stubEnv("EDSTEM_REGION", environment);
    const accepting: EdRegion[] = [region];
    const { runtime } = regionalRuntime(accepting, { tokenFile: await tokenPath("edstem-open-explicit-") });
    runtime.interactive = true;
    const { ui } = pickerUi(region, accepting);
    await createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", ...args, "--json"]);
    expect(runtime.openTokenPage).toHaveBeenCalledWith(region);
  });

  it.each(["--no-browser", "--token-stdin"])("does not open the browser for %s", async (flag) => {
    vi.stubEnv("EDSTEM_REGION", "");
    const accepting: EdRegion[] = ["us"];
    const { runtime } = regionalRuntime(accepting, { stdinLine: "picked-token", tokenFile: await tokenPath("edstem-open-skip-") });
    runtime.interactive = true;
    const { ui } = pickerUi("us", accepting);
    await createProgram(runtime, ui).parseAsync(["node", "edstem", "auth", "login", flag, "--json"]);
    expect(runtime.openTokenPage).not.toHaveBeenCalled();
  });

  it("does not open the browser without a terminal", async () => {
    vi.stubEnv("EDSTEM_REGION", "");
    const { runtime } = regionalRuntime(["us"], { stdinLine: "script-token", tokenFile: await tokenPath("edstem-open-script-") });
    expect(await run(["node", "edstem", "auth", "login", "--token-stdin", "--json"], runtime)).toBe(0);
    expect(runtime.openTokenPage).not.toHaveBeenCalled();
  });

  it("falls back to the printed link and keeps going when the browser fails to open", async () => {
    vi.stubEnv("EDSTEM_REGION", "");
    const tokenFile = await tokenPath("edstem-open-failed-");
    const accepting: EdRegion[] = ["eu"];
    const { runtime } = regionalRuntime(accepting, { tokenFile });
    runtime.interactive = true;
    vi.mocked(runtime.openTokenPage).mockRejectedValue(new Error("No browser"));
    const { password, note, ui } = pickerUi("eu", accepting);
    const warn = vi.fn();
    await createProgram(runtime, { ...ui, warn }).parseAsync(["node", "edstem", "auth", "login", "--region", "eu", "--json"]);
    expect(warn.mock.calls[0]?.[0]).toContain(ED_REGIONS.eu.tokenUrl);
    expect(note.mock.calls[0]?.[0]).toContain(ED_REGIONS.eu.tokenUrl);
    expect(password).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "picked-token", region: "eu" });
  });

  it("skips detection when EDSTEM_REGION names the region", async () => {
    vi.stubEnv("EDSTEM_REGION", "eu");
    const tokenFile = await tokenPath("edstem-region-env-");
    const { fetch, runtime } = regionalRuntime(["eu"], { stdinLine: "env-region-token", tokenFile });
    expect(await run(["node", "edstem", "auth", "login", "--token-stdin", "--json"], runtime)).toBe(0);
    expect(fetch).toHaveBeenCalledOnce();
    expect(String(fetch.mock.calls[0]?.[0])).toBe(`${ED_REGIONS.eu.apiBaseUrl}user`);
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "env-region-token", region: "eu" });
  });

  it("prefers --region over EDSTEM_REGION", async () => {
    vi.stubEnv("EDSTEM_REGION", "eu");
    const tokenFile = await tokenPath("edstem-region-flag-");
    const { fetch, runtime } = regionalRuntime(["us"], { stdinLine: "flag-token", tokenFile });
    expect(await run(["node", "edstem", "auth", "login", "--region", "us", "--token-stdin", "--json"], runtime)).toBe(0);
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "flag-token", region: "us" });
  });

  it("rejects an invalid region before reading or verifying a token", async () => {
    const { fetch, runtime, stderr } = makeRuntime();
    const read = vi.spyOn(runtime, "readStdinLine");
    expect(await run(["node", "edstem", "auth", "login", "--region", "invalid", "--token-stdin", "--json"], runtime)).toBe(2);
    expect(JSON.parse(stderr.join(""))).toMatchObject({ error: { code: "usage" } });
    expect(read).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("preserves existing credentials when a login to another region fails", async () => {
    const tokenFile = await tokenPath("edstem-region-rejected-");
    await mkdir(dirname(tokenFile), { recursive: true });
    const saved = JSON.stringify({ token: "previous-token", region: "au" });
    await writeFile(tokenFile, saved, { mode: 0o600 });
    const { fetch, runtime } = makeRuntime(401, false, fixture("user_info"), { stdinLine: "bad-token", tokenFile });
    expect(await run(["node", "edstem", "auth", "login", "--region", "eu", "--token-stdin", "--json"], runtime)).toBe(3);
    expect(String(fetch.mock.calls[0]?.[0])).toBe(`${ED_REGIONS.eu.apiBaseUrl}user`);
    expect(await readFile(tokenFile, "utf8")).toBe(saved);
  });

  it("prints the login plan without reading or saving a token on a dry run", async () => {
    const tokenFile = await tokenPath("edstem-login-dry-");
    await writeTokenFile(tokenFile);
    const { fetch, runtime, stdout } = makeRuntime(200, false, fixture("user_info"), {
      stdinLine: "stdin-token",
      tokenFile,
    });
    const planned: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      planned.push(String(text));
      return true;
    });

    vi.stubEnv("EDSTEM_TOKEN", undefined);
    try {
      expect(await run([
        "node", "edstem", "auth", "login", "--token-stdin", "--dry-run", "--json",
      ], runtime)).toBe(0);
    } finally {
      write.mockRestore();
      vi.unstubAllEnvs();
    }

    expect(planned.join("")).toBe(`Verify an Ed token and save it to ${tokenFile}.\n`);
    expect(fetch).not.toHaveBeenCalled();
    expect(stdout).toEqual([]);
    expect(await readFile(tokenFile, "utf8")).toBe("saved-token\n");
  });

  it("warns about an EDSTEM_TOKEN override on a dry run", async () => {
    const tokenFile = await tokenPath("edstem-login-dry-override-");
    const { fetch, runtime, stderr } = makeRuntime(200, false, fixture("user_info"), { tokenFile });
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    vi.stubEnv("EDSTEM_TOKEN", "environment-token");
    try {
      expect(await run(["node", "edstem", "auth", "login", "--token-stdin", "--dry-run"], runtime)).toBe(0);
    } finally {
      write.mockRestore();
      vi.unstubAllEnvs();
    }

    expect(stderr.join("")).toContain("EDSTEM_TOKEN is set and takes precedence");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects an invalid token without writing it", async () => {
    const tokenFile = await tokenPath("edstem-login-invalid-");
    const { runtime, stderr } = makeRuntime(401, false, fixture("user_info"), {
      stdinLine: "bad-token",
      tokenFile,
    });

    expect(await run(["node", "edstem", "auth", "login", "--region", "au", "--token-stdin", "--json"], runtime)).toBe(3);

    expect(JSON.parse(stderr.join(""))).toMatchObject({ error: { code: "auth" } });
    await expect(readFile(tokenFile, "utf8")).rejects.toThrow();
  });

  it("removes the token file and stays idempotent", async () => {
    const tokenFile = await tokenPath("edstem-logout-");
    await writeTokenFile(tokenFile);
    const first = makeRuntime(200, false, fixture("user_info"), { tokenFile });

    expect(await run(["node", "edstem", "auth", "logout", "--yes", "--json"], first.runtime)).toBe(0);
    expect(JSON.parse(first.stdout.join(""))).toEqual({ removed: true, tokenFile });
    await expect(readFile(tokenFile, "utf8")).rejects.toThrow();

    const second = makeRuntime(200, false, fixture("user_info"), { tokenFile });
    expect(await run(["node", "edstem", "auth", "logout", "--yes", "--json"], second.runtime)).toBe(0);
    expect(JSON.parse(second.stdout.join(""))).toEqual({ removed: false, tokenFile });
    expect(first.fetch).not.toHaveBeenCalled();
  });

  it("prints the logout plan without removing the token on a dry run", async () => {
    const tokenFile = await tokenPath("edstem-logout-dry-");
    await writeTokenFile(tokenFile);
    const { runtime, stdout } = makeRuntime(200, false, fixture("user_info"), { tokenFile });
    const planned: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      planned.push(String(text));
      return true;
    });

    try {
      expect(await run(["node", "edstem", "auth", "logout", "--dry-run", "--json"], runtime)).toBe(0);
    } finally {
      write.mockRestore();
    }

    expect(planned.join("")).toBe(`Remove the saved Ed token at ${tokenFile}.\n`);
    expect(stdout).toEqual([]);
    expect(await readFile(tokenFile, "utf8")).toBe("saved-token\n");
  });

  it("reports the token source for the environment and the token file", async () => {
    const tokenFile = await tokenPath("edstem-status-");
    await writeTokenFile(tokenFile);

    const environment = makeRuntime(200, false, fixture("user_info"), { tokenFile });
    vi.stubEnv("EDSTEM_TOKEN", "env-token");
    try {
      expect(await run(["node", "edstem", "auth", "status", "--json"], environment.runtime)).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(JSON.parse(environment.stdout.join(""))).toMatchObject({
      authenticated: true,
      source: "environment",
      region: "au",
      regionSource: "default",
      tokenFile,
    });

    const file = makeRuntime(200, false, fixture("user_info"), { tokenFile });
    vi.stubEnv("EDSTEM_TOKEN", undefined);
    try {
      expect(await run(["node", "edstem", "auth", "status", "--json"], file.runtime)).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(JSON.parse(file.stdout.join(""))).toMatchObject({
      authenticated: true,
      source: "file",
      region: "au",
      regionSource: "default",
      tokenFile,
      user: { id: 12345 },
    });
  });
});

async function writeTokenFile(tokenFile: string): Promise<void> {
  await mkdir(dirname(tokenFile), { mode: 0o700, recursive: true });
  await writeFile(tokenFile, "saved-token\n", { encoding: "utf8", mode: 0o600 });
}

function duplicateCourseIdentity(): unknown {
  const identity = fixture("user_info") as {
    courses: Array<{ course: Record<string, unknown>; role: Record<string, unknown> }>;
  };
  const enrollment = identity.courses[0];
  if (!enrollment) throw new Error("Expected a course fixture");
  identity.courses.push({
    course: {
      ...enrollment.course,
      id: 101,
      status: "archived",
      year: "2025",
    },
    role: { ...enrollment.role, course_id: 101 },
  });
  return identity;
}

describe("first-run onboarding", () => {
  afterEach(() => vi.unstubAllEnvs());

  // A fake Ed that accepts the token only in the given regions, which a test may change mid-flight.
  function verifier(accepting: EdRegion[]) {
    return vi.fn<CliRuntime["createClientForToken"]>(async (token, region) =>
      new EdClient({
        apiBaseUrl: ED_REGIONS[region].apiBaseUrl,
        fetch: async (input) => {
          const accepted = accepting.some((accept) => new URL(ED_REGIONS[accept].apiBaseUrl).host === new URL(String(input)).host);
          return new Response(JSON.stringify(accepted ? fixture("user_info") : { code: "bad_token" }), { status: accepted ? 200 : 401 });
        },
        maxRetries: 0,
        token,
      }));
  }

  // `answers` are the select menu choices in order; an unexpected prompt fails instead of looping.
  function fakeUi(answers: string[], tokens = ["onboard-token"]) {
    const select = vi.fn(async () => {
      if (!answers.length) throw new Error("Unexpected select prompt");
      return answers.shift()!;
    });
    const password = vi.fn(async () => tokens.shift() ?? "");
    const spinner = { start: vi.fn(), stop: vi.fn(), error: vi.fn(), message: vi.fn(), clear: vi.fn() };
    const warn = vi.fn();
    const ui = {
      ...createUi({ interactive: false }),
      interactive: true,
      banner: vi.fn(),
      note: vi.fn(),
      info: vi.fn(),
      warn,
      password,
      select: select as never,
      spinner: () => spinner,
    };
    return { password, select, spinner, ui, warn };
  }

  const open = vi.fn<CliRuntime["openTokenPage"]>();
  beforeEach(() => {
    open.mockReset().mockResolvedValue(undefined);
    for (const name of ["EDSTEM_TOKEN", "EDSTEM_REGION", "EDSTEM_BASE_URL"]) vi.stubEnv(name, "");
  });

  async function newTokenFile(): Promise<string> {
    return join(await mkdtemp(join(tmpdir(), "edstem-onboard-")), "config", "token");
  }

  it("keeps the token and lets the person pick the region again after a wrong pick", async () => {
    const tokenFile = await newTokenFile();
    // Au and us both accept the token, so detection cannot choose; eu is the wrong first pick.
    const { password, select, spinner, ui } = fakeUi(["eu", "region", "us"]);
    // The prompts are: region (eu), menu (region), region (us).
    await onboardToken(ui, tokenFile, verifier(["au", "us"]), open);
    expect(select).toHaveBeenCalledTimes(3);
    expect(password).toHaveBeenCalledOnce();
    expect(spinner.error).toHaveBeenCalledExactlyOnceWith("Ed did not accept this token in EU. Check the token and region.");
    expect(spinner.start).toHaveBeenLastCalledWith("Checking the token with Ed (US)");
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "onboard-token", region: "us" });
    expect(open).toHaveBeenCalledOnce();
  });

  it("detects the region without asking when only one accepts the token", async () => {
    const tokenFile = await newTokenFile();
    const { select, spinner, ui } = fakeUi([]);
    await onboardToken(ui, tokenFile, verifier(["eu"]), open);
    expect(select).not.toHaveBeenCalled();
    expect(spinner.start).toHaveBeenCalledExactlyOnceWith("Finding your Ed region");
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "onboard-token", region: "eu" });
  });

  it("asks again when nothing was pasted", async () => {
    const tokenFile = await newTokenFile();
    const { password, ui, warn } = fakeUi([], ["", "onboard-token"]);
    await onboardToken(ui, tokenFile, verifier(["eu"]), open);
    expect(password).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledExactlyOnceWith("Nothing was pasted.");
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "onboard-token", region: "eu" });
  });

  it("opens the AU token page first when no region is set", async () => {
    const { ui } = fakeUi([]);
    await onboardToken(ui, await newTokenFile(), verifier(["eu"]), open);
    expect(open).toHaveBeenCalledExactlyOnceWith("au");
  });

  it("opens the token page of the region from EDSTEM_REGION", async () => {
    vi.stubEnv("EDSTEM_REGION", "eu");
    const { ui } = fakeUi([]);
    await onboardToken(ui, await newTokenFile(), verifier(["eu"]), open);
    expect(open).toHaveBeenCalledExactlyOnceWith("eu");
  });

  it("keeps onboarding when the browser fails to open", async () => {
    open.mockRejectedValue(new Error("No browser"));
    const tokenFile = await newTokenFile();
    const { ui, warn } = fakeUi([]);
    await onboardToken(ui, tokenFile, verifier(["eu"]), open);
    expect(warn.mock.calls[0]?.[0]).toContain(ED_REGIONS.au.tokenUrl);
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "onboard-token", region: "eu" });
  });

  it("skips detection when EDSTEM_REGION is set", async () => {
    vi.stubEnv("EDSTEM_REGION", "us");
    const tokenFile = await newTokenFile();
    const verify = verifier(["us"]);
    const { select, ui } = fakeUi([]);
    await onboardToken(ui, tokenFile, verify, open);
    expect(select).not.toHaveBeenCalled();
    expect(verify).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "onboard-token", region: "us" });
  });

  it("warns about environment overrides through the UI without printing their values", async () => {
    vi.stubEnv("EDSTEM_TOKEN", "secret-token-value");
    vi.stubEnv("EDSTEM_REGION", "us");
    vi.stubEnv("EDSTEM_BASE_URL", "https://proxy.example/api/?secret=value");
    const { ui, warn } = fakeUi([]);
    await onboardToken(ui, await newTokenFile(), verifier(["us"]), open);
    const messages = warn.mock.calls.map(([message]) => String(message));
    expect(messages).toHaveLength(3);
    expect(messages.join("\n")).not.toContain("secret");
  });

  it("recovers by entering a different token and detects the region again", async () => {
    const tokenFile = await newTokenFile();
    const accepting: EdRegion[] = [];
    const verify = verifier(accepting);
    const { password, ui } = fakeUi([], ["wrong-token", "right-token"]);
    // Detection finds nothing, so the person picks eu, is rejected, and starts over after Ed learns the token.
    const answers = ["eu", "token"];
    ui.select = vi.fn(async () => {
      const answer = answers.shift()!;
      if (answer === "token") accepting.push("us");
      return answer;
    }) as never;
    await onboardToken(ui, tokenFile, verify, open);
    expect(password).toHaveBeenCalledTimes(2);
    // Three probes and one pick for the first token, three probes for the second.
    expect(verify.mock.calls.map(([, region]) => region)).toEqual(["au", "us", "eu", "eu", "au", "us", "eu"]);
    expect(JSON.parse(await readFile(tokenFile, "utf8"))).toEqual({ token: "right-token", region: "us" });
  });

  it("leaves without saving when recovery is cancelled", async () => {
    const tokenFile = await newTokenFile();
    const { ui } = fakeUi(["eu", "cancel"]);
    await expect(onboardToken(ui, tokenFile, verifier([]), open)).rejects.toMatchObject({ code: "cancelled" });
    await expect(readFile(tokenFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});
