import { describe, it, expect, vi } from "vitest";
import { runOperation } from "@bunizao/cli-kit/operations";
import { ED_OPERATIONS } from "../src/ed/catalog.js";
import { createMemoryReadCache, EdClient } from "../src/ed/client.js";

function setup(handler: (url: URL) => unknown) {
  const fetch = vi.fn(async (url: URL | RequestInfo) => Response.json(handler(new URL(String(url)))));
  const client = new EdClient({ fetch, token: "fixture" });
  const run = (name: string, args: Record<string, unknown>) =>
    runOperation(ED_OPERATIONS.find(op => op.name === name)!, client, args);
  return { fetch, run };
}

describe("agent reads", () => {
  it("limits scheduled work and encoded bytes even for multibyte previews", async () => {
    const { run, fetch } = setup(() => ({ slide: { title: "課程".repeat(500) } }));
    const result = await run("get_slides", { slideIds: Array.from({ length: 20 }, (_, i) => i+1), maxTokens: 512 });
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(512);
    expect(fetch.mock.calls.length).toBeLessThan(20);
    expect(result).toMatchObject({ items: [{ id: 1, truncated: true }], meta: { remainingIds: expect.arrayContaining([2, 20]) } });
  });

  it("deduplicates lessons and omits slide bodies in outlines without marking progress", async () => {
    const { run, fetch } = setup(() => ({ lesson: { id: 1, title: "Week", slides: [{ id: 2, title: "First", content: "secret" }] } }));
    const result = await run("get_lessons", { lessonIds: [1, 1] });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]![0])).not.toContain("view=");
    expect(JSON.stringify(result)).toContain("First");
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("ranks page-local matches, selects zero metrics and returns disjoint snippets", async () => {
    const { run } = setup(() => ({ threads: [
      { id: 1, title: "Other", document: "exam " + "x".repeat(220) + " exam", reply_count: 3 },
      { id: 2, title: "Exam" },
    ] }));
    const result = await run("search_threads", { courseId: 1, query: "exam", maxSnippets: 2,
      rankByRelevance: true, fields: ["id", "metrics.replyCount"] });
    expect(result).toEqual([
      { id: 2, metrics: { replyCount: 0 }, snippets: [{ source: "title", text: "Exam" }] },
      { id: 1, metrics: { replyCount: 3 }, snippets: [expect.anything(), expect.anything()] },
    ]);
  });

  it("resumes after the previous row when newer threads are inserted", async () => {
    const threads = [4, 3, 2, 1].map(id => ({ id }));
    const { run } = setup(url => ({ threads: threads.slice(Number(url.searchParams.get("offset"))) }));
    const args = { courseId: 7, fields: ["id"], includeMeta: true };
    const page = await run("list_threads", { ...args, limit: 2 }) as { meta: { nextCursor: string } };
    threads.unshift({ id: 5 });
    const cursor = page.meta.nextCursor;
    expect(await run("list_threads", { ...args, cursor })).toMatchObject({ items: [{ id: 2 }, { id: 1 }] });
    threads.splice(2, 1);
    await expect(run("list_threads", { ...args, cursor })).rejects.toThrow(/boundary/);
  });

  it("measures only sampled external replies and groups by UTC day", async () => {
    const row = { id: 3, user_id: 1, type: "question", created_at: "2026-01-02T01:00:00+09:00", reply_count: 2 };
    const { run, fetch } = setup(url => url.pathname.endsWith("/threads") ? { threads: [row] } :
      { thread: { ...row, answers: [
        { user_id: 1, created_at: "2026-01-01T16:01:00Z" },
        { user_id: 2, created_at: "2026-01-01T16:10:00Z" },
      ] } });
    expect(await run("get_thread_stats", { courseId: 1, groupBy: "day", top: 1, responseSample: 1 }))
      .toMatchObject({ groups: { "2026-01-01": 1 }, popular: [{ id: 3, replies: 2 }],
        firstReply: { requested: 1, measured: 1, meanSeconds: 600 } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("prioritizes staff before limiting answers and never includes excluded content", async () => {
    const { run } = setup(() => ({ users: [{ id: 3, course_role: "tutor" }], thread: {
      document: "Post body", answers: [
        { user_id: 1, is_endorsed: true, document: "Student answer" },
        { user_id: 3, document: "Staff answer", comments: [{ document: "Nested reply" }] },
      ], comments: [{ document: "Top reply" }],
    } }));
    const text = await run("read_thread", { threadId: 1, prefer: "staff", maxAnswers: 1, maxComments: 1 });
    expect(text).toContain("Staff answer");
    expect(text).toContain("Nested reply");
    expect(text).not.toMatch(/Student answer|Top reply/);
    const batch = await run("get_threads", { threadIds: [1], include: ["endorsedAnswers"] });
    expect(JSON.stringify(batch)).toContain("Student answer");
    expect(JSON.stringify(batch)).not.toMatch(/Post body|Staff answer|Nested reply/);
  });

  it("keeps compact columns aligned across optional values and regional source links", async () => {
    const { run } = setup(() => ({ threads: [
      { id: 10, number: 1, course_id: 42 }, { id: 11, number: 2, course_id: 42, subcategory: "Lab" },
    ] }));
    expect(await run("list_threads", { courseId: 42, fields: ["id", "subcategory"], format: "compact",
      includeUrl: true, maxChars: 512 })).toMatchObject({
      columns: ["id", "subcategory", "url"], rows: [
        [10, null, "https://edstem.org/au/courses/42/discussion/10"],
        [11, "Lab", "https://edstem.org/au/courses/42/discussion/11"],
      ],
    });
  });

  it("reports cache provenance without leaking it into later calls and refreshes on demand", async () => {
    const fetch = vi.fn(async () => Response.json({ thread: { id: 5, course_id: 8 } }));
    const client = new EdClient({ token: "fixture", fetch, readCache: createMemoryReadCache(), apiBaseUrl: "https://us.edstem.org/api/" });
    const op = ED_OPERATIONS.find(op => op.name === "get_thread")!;
    const args = { threadId: 5, includeCache: true, includeUrl: true };
    expect(await runOperation(op, client, args)).toMatchObject({ cache: { source: "live" },
      url: "https://edstem.org/us/courses/8/discussion/5" });
    expect(await runOperation(op, client, args)).toMatchObject({ cache: { source: "cache", ageSeconds: expect.any(Number) } });
    expect(await runOperation(op, client, { threadId: 5 })).not.toHaveProperty("cache");
    expect(await runOperation(op, client, { ...args, fresh: true })).toMatchObject({ cache: { source: "live" } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("stops sparse searches before fetching another page when the first already exceeds budget", async () => {
    const { run, fetch } = setup(() => ({ threads: Array.from({ length: 100 }, (_, i) => ({
      id: i + 1, title: i < 5 ? "match " + "a".repeat(220) : "other",
    })) }));
    const result = await run("search_threads", {
      courseId: 7, query: "match", fields: ["id", "title"], maxChars: 512,
    });
    expect(result).toMatchObject({ items: [{ id: 1 }], meta: { stopReason: "budget_limit" } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
