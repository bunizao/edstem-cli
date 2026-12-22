import { readFileSync } from "node:fs";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EdClient, type FetchLike } from "../src/ed/client.js";
import { createStdioEdMcpServer } from "../src/mcp.js";
import { createEdMcpServer } from "../src/mcp/server.js";

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), "utf8"));
}

describe("stdio MCP adapter", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("isolates discovery caches and unregisters tools outside the selected profile", async () => {
    const getClient = vi.fn(() => new EdClient({ token: "test" }));
    const server = (profile: string) => createEdMcpServer({ canWrite: () => true, profile, getClient });
    expect(() => server("typo")).toThrow();
    expect(() => server("")).not.toThrow();
    const sizes = new Map<string, number>();
    for (const profile of ["full", "minimal", "research", "student", "readonly", "full"]) {
      const client = await connectServer(server(profile));
      const { tools } = await client.listTools();
      const names = tools.map(tool => tool.name);
      sizes.set(profile, JSON.stringify(tools).length);
      expect(names.includes("create_thread")).toBe(profile === "full");
      expect(names.includes("get_thread_stats")).toBe(profile !== "minimal");
      expect(names.includes("list_grades")).toBe(!["minimal", "research"].includes(profile));
      expect(names.includes("submit_slide")).toBe(["student", "full"].includes(profile));
      expect(names.includes("show_forum_catchup")).toBe(!["minimal", "research"].includes(profile));
      if (profile === "minimal") {
        expect(names).toHaveLength(6);
        expect(client.getServerCapabilities()?.prompts).toBeUndefined();
      }
      if (profile === "readonly") {
        await expect(client.callTool({ name: "submit_slide", arguments: { slideId: 1 } }))
          .rejects.toThrow(/not found/);
      }
    }
    expect(getClient).not.toHaveBeenCalled();
    expect(sizes.get("minimal")!).toBeLessThan(sizes.get("full")! / 2);
  });

  it("exposes compact thread lists through the shared Ed modules", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(
      new Response(JSON.stringify(fixture("course_threads")), { status: 200 })
    );
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({
      arguments: { courseId: 100, limit: 2 },
      name: "list_threads",
    });
    const payload = parseToolResult(result) as Array<Record<string, unknown>>;

    expect(payload[0]).not.toHaveProperty("content");
    expect(payload[0]).not.toHaveProperty("document");
    expect(JSON.stringify(result)).not.toContain("\n  ");
  });

  it("keeps explicitly selected fields and filters unread threads before projection", async () => {
    const fetch = vi.fn<FetchLike>().mockImplementation(async () => Response.json({ threads: [
      { id: 1, course_id: 100, title: "Seen", is_seen: true },
      { id: 2, course_id: 100, title: "Unread", is_seen: false },
    ] }));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));
    const args = { courseId: 100, unread: true, fields: ["id", "courseId"] };
    const items = [{ id: 2, courseId: 100 }];
    expect(parseToolResult(await client.callTool({ name: "list_threads", arguments: args }))).toEqual(items);
    expect(parseToolResult(await client.callTool({
      name: "list_threads", arguments: { ...args, includeMeta: true },
    }))).toEqual({ items, meta: { returned: 1, complete: true, stopReason: "end" } });
    expect(parseToolResult(await client.callTool({
      name: "list_threads", arguments: { ...args, includeMeta: true, limit: 1 },
    }))).toMatchObject({ meta: { complete: false, stopReason: "result_limit" } });
  });

  it("resumes at the raw position after sparse matches and rejects changed queries", async () => {
    const rows = ["a", "hit", "b", "hit"].map((title, id) => ({ id: id + 1, title }));
    const fetch = vi.fn<FetchLike>().mockImplementation(async url => Response.json({
      threads: rows.slice(Number(new URL(String(url)).searchParams.get("offset"))),
    }));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));
    const search = (args: Record<string, unknown>) => client.callTool({
      name: "search_threads", arguments: { courseId: 100, query: "hit", fields: ["id"], ...args },
    });
    const first = parseToolResult(await search({ includeMeta: true, limit: 1 })) as { meta: { nextCursor: string } };
    expect(first).toMatchObject({ items: [{ id: 2 }] });
    const cursor = first.meta.nextCursor;
    expect(parseToolResult(await search({ cursor }))).toMatchObject({ items: [{ id: 4 }], meta: { complete: true } });
    for (const args of [{ cursor, offset: 2 }, { cursor, query: "other" }, { cursor: "1" + cursor }]) {
      expect((await search(args)).isError).toBe(true);
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("distinguishes a capped empty search from an exhaustive miss", async () => {
    const fetch = vi.fn<FetchLike>().mockImplementation(async () => Response.json({
      threads: Array.from({ length: 100 }, (_, id) => ({ id: id + 1, title: "Other" })),
    }));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));
    const result = await client.callTool({
      name: "search_threads", arguments: { courseId: 100, query: "needle", includeMeta: true },
    });
    expect(parseToolResult(result)).toEqual({
      items: [], meta: { returned: 0, complete: false, stopReason: "scan_limit", nextCursor: expect.stringMatching(/^1000\./) },
    });
  });

  it("distinguishes rate limits from invalid continuation requests", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(Response.json({}, { status: 429 }));
    const client = await connect(new EdClient({ fetch, token: "fixture", maxRetries: 0 }));
    const invalid = await client.callTool({ name: "list_threads", arguments: { courseId: 10, cursor: "bad" } });
    expect(parseToolResult(invalid)).toMatchObject({ error: { code: "INVALID_CURSOR", retryable: false } });
    const limited = await client.callTool({ name: "get_thread", arguments: { threadId: 1 } });
    expect(parseToolResult(limited)).toMatchObject({ error: { code: "RATE_LIMITED", retryable: true } });
  });

  it("applies a configurable server budget with per-call overrides", async () => {
    const fetch = vi.fn<FetchLike>().mockImplementation(async () => Response.json({
      slide: { title: "A".repeat(800) },
    }));
    const client = await connectServer(createEdMcpServer({
      canWrite: () => false, getClient: () => new EdClient({ fetch, token: "fixture" }), defaultMaxTokens: "512",
    }));
    for (const maxTokens of [undefined, 2000]) {
      const result = await client.callTool({ name: "get_slides", arguments: { slideIds: [1], maxTokens } });
      expect(parseToolResult(result)).toMatchObject({ items: [{ truncated: !maxTokens }] });
    }
  });

  it("budgets the serialized page and resumes at the first omitted match", async () => {
    const threads = [1, 2, 3].map(id => ({ id, title: '"'.repeat(130) }));
    const fetch = vi.fn<FetchLike>().mockImplementation(async url => Response.json({
      threads: threads.slice(Number(new URL(String(url)).searchParams.get("offset"))),
    }));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));
    const result = parseToolResult(await client.callTool({
      name: "list_threads", arguments: { courseId: 100, fields: ["id", "title"], maxChars: 512 },
    })) as { meta: { nextCursor: string } };
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(512);
    expect(result).toMatchObject({ items: [{ id: 1 }], meta: { stopReason: "budget_limit" } });
    expect(parseToolResult(await client.callTool({
      name: "list_threads", arguments: { courseId: 100, fields: ["id"], cursor: result.meta.nextCursor },
    }))).toMatchObject({ items: [{ id: 2 }, { id: 3 }] });
  });

  it("fits escaped previews and remaining IDs in a single batch budget", async () => {
    const fetch = vi.fn<FetchLike>().mockImplementation(async () => Response.json({
      thread: { id: 1, title: '🌱"'.repeat(400) },
    }));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));
    const result = parseToolResult(await client.callTool({
      name: "get_threads", arguments: { threadIds: [1, 2], maxChars: 512 },
    }));
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(512);
    expect(result).toMatchObject({ items: [{ id: 1, truncated: true }], meta: { remainingIds: [2] } });
    expect(JSON.stringify(result)).not.toMatch(/\\ud83c/i);
  });

  it("counts questions separately from posts and groups filtered results without thread bodies", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(Response.json({ threads: [
      { id: 1, type: "question", category: "Exam", title: "Week 1", is_seen: false },
      { id: 2, type: "question", category: "Exam", title: "Week 2", is_answered: true, is_staff_answered: true },
      { id: 3, type: "post", category: "__proto__", title: "Week 3" },
      { id: 4, type: "question", category: "Other", title: "Excluded" },
    ] }));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));
    const result = await client.callTool({
      name: "get_thread_stats", arguments: { courseId: 100, query: "week", groupBy: "category" },
    });
    expect(parseToolResult(result)).toEqual({
      total: 3, questions: 2, answered: 1, unanswered: 1, unread: 1, staffAnswered: 1,
      groupBy: "category", groups: { Exam: 2, ["__proto__"]: 1 }, meta: { complete: true, stopReason: "end" },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("continues capped stats without counting the first page twice", async () => {
    const fetch = vi.fn<FetchLike>().mockImplementation(async url => {
      const offset = Number(new URL(String(url)).searchParams.get("offset"));
      return Response.json({ threads: Array.from({ length: Math.min(100, 1001 - offset) },
        (_, index) => ({ id: offset + index + 1, type: "post" })) });
    });
    const client = await connect(new EdClient({ fetch, token: "test-token" }));
    const stats = async (cursor?: string) => parseToolResult(await client.callTool({
      name: "get_thread_stats", arguments: { courseId: 100, cursor },
    })) as { total: number; meta: { nextCursor?: string } };
    const first = await stats();
    expect(first).toMatchObject({ total: 1000, meta: { complete: false, nextCursor: expect.any(String) } });
    expect(await stats(first.meta.nextCursor)).toMatchObject({ total: 1, meta: { complete: true } });
  });

  it("batches unique IDs in order, caps Markdown and isolates missing threads", async () => {
    const fetch = vi.fn<FetchLike>().mockImplementation(async url => {
      const id = Number(String(url).split("/").pop());
      if (id === 9) return Response.json({ message: "internal detail" }, { status: 404 });
      return Response.json({ thread: { id, title: "Long preview", course_id: 100, number: id } });
    });
    const client = await connect(new EdClient({ fetch, token: "test-token" }));
    const result = await client.callTool({
      name: "get_threads", arguments: { threadIds: [3, 9, 3, 1], maxCharsPerThread: 5 },
    });
    expect(parseToolResult(result)).toEqual({
      items: [3, 1].map(id => ({ id, markdown: expect.stringMatching(/^.{5}$/s), truncated: true })),
      errors: [{ id: 9, error: "api", status: 404 }],
      meta: { requested: 3, succeeded: 2, failed: 1 },
    });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("bounds concurrent reads and keeps input order when responses arrive out of order", async () => {
    let active = 0;
    let peak = 0;
    let releaseFirst!: () => void;
    const first = new Promise<void>(resolve => { releaseFirst = resolve; });
    const fetch = vi.fn<FetchLike>().mockImplementation(async url => {
      const id = Number(String(url).split("/").pop());
      peak = Math.max(peak, ++active);
      if (id === 1) await first;
      else await Promise.resolve();
      if (id === 5) releaseFirst();
      active--;
      return Response.json({ thread: { id, number: id, course_id: 100, title: "Preview" } });
    });
    const client = await connect(new EdClient({ fetch, token: "test-token" }));
    const threadIds = [1, 2, 3, 4, 5, 6];
    const result = await client.callTool({ name: "get_threads", arguments: { threadIds } });
    expect(peak).toBe(4);
    expect(parseToolResult(result)).toMatchObject({ items: threadIds.map(id => ({ id, truncated: false })) });
  });

  it("filters explicit staff answer flags and excludes unknown values", async () => {
    const fetch = vi.fn<FetchLike>().mockImplementation(async () => Response.json({ threads: [
      { id: 1, is_staff_answered: true }, { id: 2, is_staff_answered: false }, { id: 3 },
    ] }));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));
    for (const hasStaffAnswer of [true, false]) {
      const result = await client.callTool({
        name: "list_threads", arguments: { courseId: 100, hasStaffAnswer, fields: ["id"] },
      });
      expect(parseToolResult(result)).toEqual([{ id: hasStaffAnswer ? 1 : 2 }]);
    }
  });

  it("includes nested staff replies without quoting student messages or exposing names", async () => {
    const data = fixture("thread_detail") as { thread: { comments: Array<{ comments: unknown[] }> } };
    data.thread.comments[0]!.comments.push({ id: 99, type: "comment", user_id: 67890, document: "Follow up" });
    const fetch = vi.fn<FetchLike>().mockResolvedValue(Response.json(data));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));
    const result = await client.callTool({ name: "get_threads", arguments: { threadIds: [5001], view: "staff" } });
    const text = JSON.stringify(parseToolResult(result));
    expect(text).toContain("Use brew");
    expect(text).toContain("Follow up");
    expect(text).not.toMatch(/macOS|Bob TA|Thanks|same question/);
  });

  it("reports staff replies in triage without sending thread bodies", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(Response.json(fixture("thread_detail")));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));
    const payload = parseToolResult(await client.callTool({
      name: "get_threads", arguments: { threadIds: [5001], view: "triage" },
    }));
    expect(payload).toMatchObject({ items: [{ id: 5001, endorsement: { hasStaffAnswer: true } }] });
    expect(JSON.stringify(payload)).not.toContain("macOS");
  });

  it("rejects excessive batches and private fields before fetching, and propagates auth errors", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(Response.json({}, { status: 401 }));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));
    for (const [name, args] of [
      ["get_threads", { threadIds: Array(21).fill(1) }],
      ["list_threads", { courseId: 100, fields: ["document"] }],
    ] as const) {
      expect((await client.callTool({ name, arguments: args })).isError).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect((await client.callTool({ name: "get_threads", arguments: { threadIds: [1] } })).isError).toBe(true);
  });

  it("extracts bounded search snippets from summaries without detail requests", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(Response.json({ threads: [
      { id: 1, title: "Exam", document: "x".repeat(300) + " Exam date " + "y".repeat(300) },
      { id: 2, title: "EXAM date", document: "" },
    ] }));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));
    const result = await client.callTool({
      name: "search_threads", arguments: { courseId: 100, query: "exam", includeSnippets: true, fields: ["id"] },
    });
    expect(parseToolResult(result)).toEqual([
      { id: 1, snippet: { source: "body", text: expect.stringMatching(/^….{0,60}Exam date.{0,140}…$/) } },
      { id: 2, snippet: { source: "title", text: "EXAM date" } },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("searches threads client-side across the title and body", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(
      new Response(JSON.stringify(fixture("course_threads")), { status: 200 })
    );
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({
      arguments: { courseId: 100, query: "python MACOS" },
      name: "search_threads",
    });

    expect(parseToolResult(result)).toEqual([
      expect.objectContaining({ id: 5001, title: "How do I install Python?" }),
    ]);
  });

  it("forwards offset from search_threads to Ed", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(
      new Response(JSON.stringify(fixture("course_threads")), { status: 200 })
    );
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    await client.callTool({
      arguments: { courseId: 100, offset: 30, query: "python" },
      name: "search_threads",
    });

    expect(new URL(String(fetch.mock.calls[0]?.[0])).searchParams.get("offset")).toBe("30");
  });

  it("applies offset and since to list_threads", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(
      new Response(JSON.stringify(fixture("course_threads")), { status: 200 })
    );
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({
      arguments: { courseId: 100, offset: 5, since: "2026-01-16" },
      name: "list_threads",
    });

    expect(parseToolResult(result)).toEqual([expect.objectContaining({ id: 5002 })]);
    expect(new URL(String(fetch.mock.calls[0]?.[0])).searchParams.get("offset")).toBe("5");
  });

  it("reports an unparsable since value as an invalid argument", async () => {
    const client = await connect(new EdClient({ fetch: vi.fn<FetchLike>(), token: "test-token" }));

    const result = await client.callTool({
      arguments: { courseId: 100, since: "last tuesday" },
      name: "list_threads",
    });

    expect(result.isError).toBe(true);
    expect(parseToolResult(result)).toMatchObject({
      error: { message: expect.stringContaining("Invalid time value"), type: "INVALID_ARGUMENT" },
    });
  });

  it("describes dynamic lesson filters and thread category levels", async () => {
    const client = await connect(new EdClient({ fetch: vi.fn<FetchLike>(), token: "test-token" }));

    const { tools } = await client.listTools();
    const lessons = tools.find((tool) => tool.name === "list_lessons");
    const threads = tools.find((tool) => tool.name === "list_threads");
    const lessonProperties = lessons?.inputSchema.properties as
      | Record<string, { description?: string }>
      | undefined;
    const threadProperties = threads?.inputSchema.properties as
      | Record<string, { description?: string }>
      | undefined;

    expect(lessons?.description).toContain("a unit code, or part of the unit name");
    expect(lessonProperties?.courseId?.description).toContain("unit code as Ed shows it");
    expect(lessonProperties?.module?.description).toContain("module name as Ed shows it");
    expect(lessonProperties?.state?.description).toContain('"active" or "scheduled"');
    expect(lessonProperties?.status?.description).toContain('"unattempted", "attempted", or "completed"');
    expect(threads?.description).toContain("category is top-level");
    expect(threadProperties?.subcategory?.description).toContain("second-level");
    expect(threadProperties?.sort?.description).toContain("pinned threads");
  });

  it("gives every tool a title and every input field a description", async () => {
    const client = await connect(new EdClient({ fetch: vi.fn<FetchLike>(), token: "test-token" }));

    const { tools } = await client.listTools();

    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(tool.title, `${tool.name} is missing a title`).toBeTruthy();
      for (const [field, path] of describableFields(tool.inputSchema)) {
        expect(field.description, `${tool.name}.${path} is missing a description`).toBeTruthy();
      }
    }
  });

  it("annotates every tool as closed-world and marks write idempotency", async () => {
    const client = await connect(new EdClient({ fetch: vi.fn<FetchLike>(), token: "test-token" }));

    const { tools } = await client.listTools();
    const annotations = new Map(tools.map((tool) => [tool.name, tool.annotations]));

    for (const tool of tools) {
      expect(tool.annotations?.openWorldHint, `${tool.name} is not closed-world`).toBe(false);
    }
    expect(annotations.get("list_threads")).toMatchObject({
      idempotentHint: true,
      readOnlyHint: true,
    });
    expect(annotations.get("mark_lessons_read")).toMatchObject({
      destructiveHint: false,
      idempotentHint: true,
      readOnlyHint: false,
    });
    expect(annotations.get("submit_slide")).toMatchObject({ idempotentHint: false });
    expect(annotations.get("submit_slide_answer")).toMatchObject({ idempotentHint: false });
  });

  it("lists course modules with their lesson counts", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(new Response(JSON.stringify({
      lessons: [
        { id: 1, module_id: 7 },
        { id: 2, module_id: 7 },
        { id: 3, module_id: 8 },
      ],
      modules: [{ id: 7, name: "Week 1" }, { id: 8, name: "Week 2" }, { id: 9, name: "Extras" }],
    }), { status: 200 }));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({ arguments: { courseId: 100 }, name: "list_modules" });

    expect(parseToolResult(result)).toEqual([
      { id: 7, name: "Week 1", lessonCount: 2 },
      { id: 8, name: "Week 2", lessonCount: 1 },
      { id: 9, name: "Extras", lessonCount: 0 },
    ]);
    expect(fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/api/courses/100/lessons",
    ]);
  });

  it("offers a triage prompt for unanswered threads", async () => {
    const client = await connect(new EdClient({ fetch: vi.fn<FetchLike>(), token: "test-token" }));

    const { prompts } = await client.listPrompts();
    const result = await client.getPrompt({
      arguments: { courseId: "FIT2014", limit: "5" },
      name: "triage_unanswered",
    });
    const [message] = result.messages;

    expect(prompts.map((prompt) => prompt.name)).toContain("triage_unanswered");
    expect(message?.role).toBe("user");
    expect(message?.content).toMatchObject({ type: "text" });
    const text = (message?.content as { text: string }).text;
    expect(text).toContain("courseId=FIT2014");
    expect(text).toContain("answered=false");
    expect(text).toContain("limit=5");
    expect(text).toContain("get_threads");
    expect(text).toContain("includeMeta=true");
  });

  it("resolves a course code inside one MCP tool call", async () => {
    const fetch = vi.fn<FetchLike>().mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/user") {
        return new Response(JSON.stringify(fixture("user_info")), { status: 200 });
      }
      if (path === "/api/courses/100/lessons") {
        return new Response(JSON.stringify({ lessons: [], modules: [] }), { status: 200 });
      }
      return new Response(null, { status: 404 });
    });
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({
      arguments: { courseId: "cs101" },
      name: "list_lessons",
    });

    expect(result.isError).not.toBe(true);
    expect(parseToolResult(result)).toEqual([]);
    expect(fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/api/user",
      "/api/courses/100/lessons",
    ]);
  });

  it("lists the user's own grades without Ed's identifying fields", async () => {
    const responses: Record<string, unknown> = {
      "/api/courses/100/lessons": {
        lessons: [
          { id: 7001, kind: "attempt", module_id: 7, submitted_at: "2026-03-02T10:00:00+11:00", title: "Assignment 1" },
          { id: 7002, kind: "attempt", module_id: 7, submitted_at: null, title: "Assignment 2" },
          { id: 7003, kind: "content", module_id: 7, title: "Assignment notes" },
        ],
        modules: [{ id: 7, name: "Week 1" }],
      },
      "/api/lessons/7001/attempts/12345": {
        attempts: [{ id: 32, lesson_id: 7001, submitted_at: "2026-03-02T10:00:00+11:00", user_id: 12345 }],
        final_id: 32,
      },
      "/api/lessons/7001/marking_status": {
        attempt_result: { email: "alice@university.edu", mark: 7.5, name: "Alice", user_id: 12345 },
        lesson_markable_marking_status: [{ lesson_markable_id: 1, unmarked_user_ids: [999] }],
        slide_totals: { 10: 4, 11: 6 },
      },
      "/api/user": fixture("user_info"),
    };
    const fetch = vi.fn<FetchLike>(async (input) => {
      const body = responses[new URL(String(input)).pathname];
      return body ? new Response(JSON.stringify(body), { status: 200 }) : new Response(null, { status: 404 });
    });
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const all = await client.callTool({ arguments: { courseId: 100 }, name: "list_grades" });

    expect(all.isError).not.toBe(true);
    expect(parseToolResult(all)).toEqual([
      expect.objectContaining({ grade: 7.5, lessonId: 7001, max: 10, status: "graded", title: "Assignment 1" }),
      { lessonId: 7002, status: "not_submitted", title: "Assignment 2" },
    ]);
    expect(JSON.stringify(all)).not.toMatch(/alice|999/i);
    // Content lessons and lessons never submitted cost no grade requests.
    expect(fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).not.toContain(
      "/api/lessons/7002/attempts/12345"
    );

    fetch.mockClear();
    const one = await client.callTool({ arguments: { courseId: 100, queries: ["assignment", "2"] }, name: "list_grades" });

    expect(parseToolResult(one)).toEqual([{ lessonId: 7002, status: "not_submitted", title: "Assignment 2" }]);
    // The user is cached from the first call, and the only match was never submitted.
    expect(fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(["/api/courses/100/lessons"]);
  });

  it("rejects ambiguous course codes before requesting course data", async () => {
    const identity = fixture("user_info") as {
      courses: Array<{ course: Record<string, unknown>; role: Record<string, unknown> }>;
    };
    const enrollment = identity.courses[0];
    if (!enrollment) throw new Error("Expected a course fixture");
    identity.courses.push({
      course: { ...enrollment.course, id: 101, status: "archived", year: "2025" },
      role: { ...enrollment.role, course_id: 101 },
    });
    const fetch = vi.fn<FetchLike>().mockResolvedValue(
      new Response(JSON.stringify(identity), { status: 200 })
    );
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({
      arguments: { courseId: "CS101" },
      name: "list_lessons",
    });

    expect(result.isError).toBe(true);
    expect(parseToolResult(result)).toMatchObject({
      error: { message: expect.stringContaining("is ambiguous"), type: "INVALID_ARGUMENT",
        code: "COURSE_AMBIGUOUS", suggestedTool: "list_courses", retryable: false,
        candidates: expect.arrayContaining([expect.objectContaining({ id: 101 })]) },
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("returns available lesson values for an invalid filter", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(new Response(JSON.stringify({
      lessons: [
        { id: 1, module_id: 7, state: "active", status: "unattempted", type: "general" },
        { id: 2, module_id: 7, state: "scheduled", status: "completed", type: "general" },
      ],
      modules: [{ id: 7, name: "Week 1" }],
    }), { status: 200 }));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({
      arguments: { courseId: 100, status: "pending" },
      name: "list_lessons",
    });

    expect(result.isError).toBe(true);
    expect(parseToolResult(result)).toEqual({
      error: {
        message: 'Unknown lesson status "pending". Available values: completed, unattempted. '
          + 'Use "all" or omit the filter to include every value.',
        type: "INVALID_ARGUMENT",
      },
    });
  });

  it("does not duplicate payloads in structuredContent", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(
      new Response(JSON.stringify(fixture("thread_detail")), { status: 200 })
    );
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({ arguments: { threadId: 5001 }, name: "get_thread" });

    expect(result).not.toHaveProperty("structuredContent");
    expect(parseToolResult(result)).toHaveProperty("users.67890.name", "Bob TA");
  });

  it("exposes lesson files as structured metadata and resource links", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(new Response(JSON.stringify({
      lesson: {
        id: 7001,
        outline: '<file filename="external.pdf" url="https://example.com/external.pdf"/>',
        slides: [{
          id: 10,
          index: 1,
          title: "Workshop Slides",
          type: "pdf",
          file_url: "https://static.edusercontent.com/files/slides",
        }],
      },
    }), { status: 200 }));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({
      arguments: { lessonId: 7001 },
      name: "list_lesson_files",
    });

    expect(parseToolResult(result)).toEqual([
      expect.objectContaining({ filename: "Workshop Slides.pdf", slideId: 10 }),
    ]);
    expect(result.content).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "Workshop Slides.pdf",
        type: "resource_link",
        uri: "https://static.edusercontent.com/files/slides",
      }),
    ]));
    expect(JSON.stringify(result)).not.toContain("example.com");
  });

  it("refuses to mark every lesson as read without queries or all", async () => {
    const fetch = vi.fn<FetchLike>();
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({
      arguments: { courseId: 100 },
      name: "mark_lessons_read",
    });

    expect(result.isError).toBe(true);
    expect(parseToolResult(result)).toMatchObject({
      error: { message: expect.stringContaining("all"), type: "INVALID_ARGUMENT" },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("marks lessons as read when all is set", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(
      new Response(JSON.stringify({ lessons: [], modules: [] }), { status: 200 })
    );
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({
      arguments: { all: true, courseId: 100 },
      name: "mark_lessons_read",
    });

    expect(result.isError).not.toBe(true);
    expect(parseToolResult(result)).toEqual([]);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("requires at least one choice to submit an answer", async () => {
    const fetch = vi.fn<FetchLike>();
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({
      arguments: { choices: [], questionId: 2 },
      name: "submit_slide_answer",
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("choices");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("projects a single slide instead of returning Ed's raw slide", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(new Response(JSON.stringify({
      slide: {
        content: "<document><paragraph>Recap</paragraph></document>",
        course_id: 100,
        id: 10,
        index: 1,
        is_hidden: false,
        lesson_id: 7001,
        title: "Recap",
        type: "document",
      },
    }), { status: 200 }));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({ arguments: { slideId: 10 }, name: "get_slide" });

    expect(parseToolResult(result)).toEqual({
      content: "<document><paragraph>Recap</paragraph></document>",
      courseId: 100,
      id: 10,
      index: 1,
      lessonId: 7001,
      title: "Recap",
      type: "document",
    });
  });

  it("returns thread Markdown for both read_thread lookup forms", async () => {
    const byId = await connect(new EdClient({ fetch: threadFetch(), token: "test-token" }));

    const direct = await byId.callTool({ arguments: { threadId: 5001 }, name: "read_thread" });

    expect(direct.isError).not.toBe(true);
    expect(toolText(direct)).toContain("# #1 How do I install Python?");

    const fetch = threadFetch();
    const byNumber = await connect(new EdClient({ fetch, token: "test-token" }));

    const resolved = await byNumber.callTool({
      arguments: { courseId: "CS101", number: 1 },
      name: "read_thread",
    });

    expect(toolText(resolved)).toContain("# #1 How do I install Python?");
    expect(fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/api/user",
      "/api/courses/100/threads/1",
    ]);
  });

  it("rejects read_thread arguments that mix both lookup forms", async () => {
    const fetch = threadFetch();
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const mixed = await client.callTool({
      arguments: { courseId: 100, number: 1, threadId: 5001 },
      name: "read_thread",
    });
    const incomplete = await client.callTool({
      arguments: { courseId: 100 },
      name: "read_thread",
    });

    expect(mixed.isError).toBe(true);
    expect(toolText(mixed)).toContain("Provide either threadId, or both courseId and number.");
    expect(incomplete.isError).toBe(true);
    expect(toolText(incomplete)).toContain("Provide either threadId, or both courseId and number.");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns lesson and slide Markdown as plain text", async () => {
    const fetch = vi.fn<FetchLike>().mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/lessons/7001") {
        return new Response(JSON.stringify({
          lesson: {
            id: 7001,
            slides: [{ id: 10, index: 1, title: "Workshop Slides", type: "pdf" }],
            title: "Workshop",
          },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        slide: {
          file_url: "https://static.edusercontent.com/files/slides",
          id: 10,
          index: 1,
          lesson_id: 7001,
          title: "Workshop Slides",
          type: "pdf",
        },
      }), { status: 200 });
    });
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const lesson = await client.callTool({ arguments: { lessonId: 7001 }, name: "read_lesson" });
    const slide = await client.callTool({ arguments: { slideId: 10 }, name: "read_slide" });

    expect(toolText(lesson)).toContain("# Workshop");
    expect(toolText(lesson)).toContain("### 1. Workshop Slides");
    expect(toolText(slide)).toContain("# Workshop Slides");
    expect(toolText(slide)).toContain(
      "File: [Workshop Slides](https://static.edusercontent.com/files/slides)"
    );
  });

  it("exposes thread files as structured metadata and resource links", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(
      new Response(JSON.stringify(fixture("thread_files")), { status: 200 })
    );
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({
      arguments: { threadId: 5001 },
      name: "list_thread_files",
    });

    expect(parseToolResult(result)).toEqual([
      expect.objectContaining({ filename: "starter.zip", source: "thread", threadId: 5001 }),
      expect.objectContaining({ filename: "solution.pdf", commentId: 9001 }),
      expect.objectContaining({ filename: "notes.txt", commentId: 9010 }),
    ]);
    expect(result.content).toEqual(expect.arrayContaining([
      expect.objectContaining({
        description: "Thread 5001 file",
        name: "starter.zip",
        type: "resource_link",
        uri: "https://static.edusercontent.com/files/starter",
      }),
    ]));
  });

  it("enforces write scope at the MCP seam", async () => {
    const edClient = new EdClient({ fetch: vi.fn<FetchLike>(), token: "test-token" });
    const client = await connectServer(
      createEdMcpServer({ canWrite: () => false, getClient: () => edClient })
    );

    const result = await client.callTool({
      arguments: { choices: [1], questionId: 2 },
      name: "submit_slide_answer",
    });

    expect(result.isError).toBe(true);
    expect(parseToolResult(result)).toHaveProperty("error.type", "INSUFFICIENT_SCOPE");
  });

  it.each([
    ["Help **me**", "<paragraph>Help <bold>me</bold></paragraph>"],
    [
      "[search](https://example.org/search?q=*term*)",
      '<paragraph><link href="https://example.org/search?q=*term*">search</link></paragraph>',
    ],
  ])("creates a thread from Markdown and reports it back: %s", async (body, content) => {
    const fetch = vi.fn<FetchLike>().mockImplementation(async () => new Response(
      JSON.stringify({ thread: { course_id: 100, id: 5100, number: 44, title: "Install" } }),
      { status: 200 }
    ));
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({
      arguments: { body, courseId: 100, title: "Install", type: "question" },
      name: "create_thread",
    });

    expect(result.isError).not.toBe(true);
    expect(parseToolResult(result)).toMatchObject({ id: 5100, number: 44, title: "Install" });
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(new URL(String(url)).pathname).toBe("/api/courses/100/threads");
    expect(JSON.parse(String(init?.body)).thread).toMatchObject({
      content: `<document version="2.0">${content}</document>`,
      is_private: false,
      title: "Install",
      type: "question",
    });
  });

  it("refuses to reply under a comment from another thread", async () => {
    const fetch = vi.fn<FetchLike>().mockImplementation(async (_input, init) => {
      if (init?.method === "POST") throw new Error("Unexpected POST");
      return new Response(JSON.stringify(fixture("thread_detail")), { status: 200 });
    });
    const client = await connect(new EdClient({ fetch, token: "test-token" }));

    const result = await client.callTool({
      arguments: { body: "Same here.", threadId: 5001, toCommentId: 4242 },
      name: "reply_thread",
    });

    expect(result.isError).toBe(true);
    expect(parseToolResult(result)).toEqual({
      error: {
        message: "Comment 4242 does not belong to thread 5001.",
        type: "INVALID_ARGUMENT",
      },
    });
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
  });

  it("gates posting tools behind canPost even when writes are allowed", async () => {
    const fetch = vi.fn<FetchLike>();
    const edClient = new EdClient({ fetch, token: "test-token" });
    const client = await connectServer(createEdMcpServer({
      canPost: () => false,
      canWrite: () => true,
      getClient: () => edClient,
    }));

    const result = await client.callTool({
      arguments: { body: "Hi", threadId: 5001 },
      name: "reply_thread",
    });

    expect(result.isError).toBe(true);
    expect(parseToolResult(result)).toMatchObject({
      error: {
        message: "Posting is disabled; set EDSTEM_ALLOW_POSTING=1 for edstem-mcp.",
        type: "INSUFFICIENT_SCOPE",
      },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("disables posting on the stdio server until EDSTEM_ALLOW_POSTING is set", async () => {
    const fetch = vi.fn<FetchLike>();
    const edClient = new EdClient({ fetch, token: "test-token" });
    vi.stubEnv("EDSTEM_ALLOW_POSTING", "");
    cleanups.push(async () => {
      vi.unstubAllEnvs();
    });
    const client = await connectServer(createStdioEdMcpServer(edClient));

    const result = await client.callTool({
      arguments: { body: "Hi", courseId: 100, title: "Hi", type: "post" },
      name: "create_thread",
    });

    expect(result.isError).toBe(true);
    expect(parseToolResult(result)).toHaveProperty("error.type", "INSUFFICIENT_SCOPE");
    expect(fetch).not.toHaveBeenCalled();
  });

  async function connect(edClient: EdClient): Promise<Client> {
    return connectServer(createEdMcpServer({ canWrite: () => true, getClient: () => edClient }));
  }

  async function connectServer(server: McpServer): Promise<Client> {
    const client = new Client({ name: "test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    cleanups.push(async () => client.close(), async () => server.close());
    return client;
  }
});

function parseToolResult(result: Awaited<ReturnType<Client["callTool"]>>): unknown {
  return JSON.parse(toolText(result)) as unknown;
}

function toolText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ text?: string; type: string }>;
  return content[0]?.text ?? "null";
}

function threadFetch(): ReturnType<typeof vi.fn<FetchLike>> {
  return vi.fn<FetchLike>().mockImplementation(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/user") {
      return new Response(JSON.stringify(fixture("user_info")), { status: 200 });
    }
    return new Response(JSON.stringify(fixture("thread_detail")), { status: 200 });
  });
}

type JsonSchema = {
  description?: string;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
};

/** Walk a tool input schema and yield every field that should carry a description. */
function describableFields(schema: JsonSchema, path = ""): Array<[JsonSchema, string]> {
  return Object.entries(schema.properties ?? {}).flatMap(([name, field]) => {
    const fieldPath = path ? `${path}.${name}` : name;
    return [
      [field, fieldPath] as [JsonSchema, string],
      ...describableFields(field, fieldPath),
      ...(field.items ? describableFields(field.items, `${fieldPath}[]`) : []),
    ];
  });
}
