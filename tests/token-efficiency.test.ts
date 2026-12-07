import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { reportJsonError } from "../src/cli-error.js";
import { edCatalog } from "../src/ed/catalog.js";
import { EdClient, type FetchLike } from "../src/ed/client.js";
import { EdInputError } from "../src/ed/operations.js";
import { projectLessonDetail, projectThreadDetail, projectUser } from "../src/ed/projections.js";
import { renderEdXmlToMarkdown } from "../src/ed/xml.js";
import { lessonToMarkdown, threadToMarkdown } from "../src/markdown.js";
import { createStdioEdMcpServer } from "../src/mcp.js";
import { createEdMcpServer } from "../src/mcp/server.js";
import { buildForumCatchup } from "../src/mcp/widgets.js";

describe("token efficiency optimizations", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function connectServer(
    server: McpServer,
    capabilities?: Record<string, unknown>
  ): Promise<Client> {
    const client = new Client(
      { name: "token-test", version: "1.0.0" },
      capabilities ? { capabilities: capabilities as never } : undefined
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    cleanups.push(async () => client.close(), async () => server.close());
    return client;
  }

  it("strips $schema and MAX_SAFE_INTEGER noise from MCP tools/list schemas", async () => {
    const edClient = new EdClient({ fetch: vi.fn<FetchLike>(), token: "t" });
    const client = await connectServer(createEdMcpServer({ canWrite: () => true, getClient: () => edClient }));

    const listed = await client.listTools();
    const serialized = JSON.stringify(listed);

    expect(serialized).not.toContain('"$schema"');
    expect(serialized).not.toContain("9007199254740991");
    expect(serialized).not.toContain("-9007199254740991");
  });

  it("omits unavailable write/post tools from tools/list while keeping INSUFFICIENT_SCOPE on direct call", async () => {
    const edClient = new EdClient({ fetch: vi.fn<FetchLike>(), token: "t" });

    // Read-only session omits all 5 write/post tools from tools/list
    const readOnly = await connectServer(createEdMcpServer({ canWrite: () => false, getClient: () => edClient }));
    const roNames = (await readOnly.listTools()).tools.map((t) => t.name);
    expect(roNames).not.toContain("create_thread");
    expect(roNames).not.toContain("reply_thread");
    expect(roNames).not.toContain("submit_slide");
    expect(roNames).not.toContain("mark_lessons_read");
    const denied = await readOnly.callTool({ arguments: { slideId: 1 }, name: "submit_slide" });
    expect(denied.isError).toBe(true);

    // Write-without-post omits only create_thread and reply_thread
    const noPost = await connectServer(createEdMcpServer({ canPost: () => false, canWrite: () => true, getClient: () => edClient }));
    const npNames = (await noPost.listTools()).tools.map((t) => t.name);
    expect(npNames).toContain("submit_slide");
    expect(npNames).not.toContain("create_thread");
    expect(npNames).not.toContain("reply_thread");
  });

  it("auto-gates stdio show_* widget tools behind MCP Apps UI client capability", async () => {
    const edClient = new EdClient({ fetch: vi.fn<FetchLike>(), token: "t" });
    vi.stubEnv("EDSTEM_WIDGETS", "");
    vi.stubEnv("EDSTEM_ALLOW_POSTING", "");

    // Plain CLI/coding agent client without UI extension -> omits show_* and posting tools
    const plain = await connectServer(createStdioEdMcpServer(edClient));
    const plainNames = (await plain.listTools()).tools.map((t) => t.name);
    expect(plainNames.some((n) => n.startsWith("show_"))).toBe(false);
    expect(plainNames).not.toContain("create_thread");
    expect(plain.getInstructions()).toBeUndefined();

    // MCP Apps UI host advertising io.modelcontextprotocol/ui -> automatically receives show_*
    const uiHost = await connectServer(createStdioEdMcpServer(edClient), {
      extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
    });
    const uiNames = (await uiHost.listTools()).tools.map((t) => t.name);
    expect(uiNames).toContain("show_forum_catchup");
    expect(uiNames).toContain("show_lesson_progress");
  });

  it("emits bare URLs, suppresses empty formatting markers, and cleans invisible whitespace in XML/Markdown", () => {
    const xml =
      '<document><paragraph>Visit <link href="https://example.com/a">https://example.com/a</link>, ' +
      '<link href="https://example.com/b"/>, and <link href="https://example.com/c">docs</link>. ' +
      '<bold></bold><italic>  </italic><code></code>clean&nbsp;text\u200B\uFEFF   \nnext   </paragraph></document>';

    const rendered = renderEdXmlToMarkdown(xml);
    expect(rendered).toBe(
      "Visit https://example.com/a, https://example.com/b, and [docs](https://example.com/c). clean text\nnext"
    );

    // Thread Markdown strips fractional timestamp zeros and avoids trailing indentation on blank comment lines
    const md = threadToMarkdown({
      answers: [],
      author: { avatar: "https://cdn/a.png", courseRole: "student", email: "", id: 1, name: "Ada", role: "student" },
      category: "General",
      comments: [{
        author: { avatar: "", courseRole: "student", email: "", id: 2, name: "Bob", role: "student" },
        comments: [],
        content: "",
        createdAt: "2026-09-01T10:00:00.000Z",
        document: "Line 1\n\nLine 2",
        id: 10,
        isAnonymous: false,
        isEndorsed: false,
        isResolved: false,
        type: "comment",
        userId: 2,
        vote: 0,
        voteCount: 0,
      }],
      content: "",
      courseId: 100,
      createdAt: "2026-09-01T09:00:00.000Z",
      document: "Body",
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
      metrics: { flagCount: 0, newReplyCount: 0, replyCount: 1, starCount: 0, uniqueViewCount: 0, unresolvedCount: 0, viewCount: 0, voteCount: 0 },
      number: 1,
      subcategory: "",
      subsubcategory: "",
      title: "T",
      type: "post",
      updatedAt: "2026-09-01T09:30:00.500Z",
      userId: 1,
      vote: 0,
    });
    expect(md).toContain("- **Created:** 2026-09-01T09:00:00Z");
    expect(md).toContain("- **Updated:** 2026-09-01T09:30:00Z");
    expect(md).toContain("- **Bob** - 2026-09-01T10:00:00Z");
    expect(md).not.toMatch(/[ \t]+\n/);
  });

  it("supports outline and slide-range slicing on lessonToMarkdown and includeContent=false on get_lesson", () => {
    const lesson = {
      availableAt: "",
      courseId: 100,
      createdAt: "",
      dueAt: "",
      id: 7001,
      isHidden: false,
      isTimed: false,
      isUnlisted: false,
      kind: "content",
      lockedAt: "",
      moduleId: 1,
      moduleName: "Week 1",
      number: 1,
      openable: true,
      openableWithoutAttempt: false,
      outline: "<document><paragraph>Intro</paragraph></document>",
      slideCount: 3,
      slides: [
        { content: "Body one", courseId: 100, fileUrl: "", id: 11, index: 1, isHidden: false, lessonId: 7001, status: "completed", title: "One", type: "document" },
        { content: "Body two", courseId: 100, fileUrl: "", id: 12, index: 2, isHidden: false, lessonId: 7001, status: "attempted", title: "Two", type: "quiz" },
        { content: "Body three", courseId: 100, fileUrl: "", id: 13, index: 3, isHidden: false, lessonId: 7001, status: "unattempted", title: "Three", type: "document" },
      ],
      solutionsAt: "",
      state: "active",
      status: "attempted",
      submittedAt: "",
      title: "Lesson A",
      type: "general",
      updatedAt: "",
    };

    const outlineMd = lessonToMarkdown(lesson, { outline: true });
    expect(outlineMd).toContain("- 1. One (slide 11, document, completed)");
    expect(outlineMd).toContain("- 2. Two (slide 12, quiz, attempted)");
    expect(outlineMd).not.toContain("Body one");
    expect(outlineMd).not.toContain("Body two");

    const slicedMd = lessonToMarkdown(lesson, { fromSlide: 2, toSlide: 2 });
    expect(slicedMd).toContain("Showing slides 2-2 of 3.");
    expect(slicedMd).toContain("Body two");
    expect(slicedMd).not.toContain("Body one");
    expect(slicedMd).not.toContain("Body three");

    const compactDetail = projectLessonDetail(lesson, { includeContent: false });
    expect(compactDetail.slides).toEqual([
      { id: 11, index: 1, status: "completed", title: "One", type: "document" },
      { id: 12, index: 2, status: "attempted", title: "Two", type: "quiz" },
      { id: 13, index: 3, status: "unattempted", title: "Three", type: "document" },
    ]);
  });

  it("keeps CLI/core projections lossless (avatar, courseId, defaults) while compacting strictly in MCP responses", async () => {
    // Shared CLI / core projections keep avatar verbatim
    expect(projectUser({
      avatar: "https://static.edusercontent.com/avatars/123.png",
      courseRole: "student",
      email: "a@b.c",
      id: 1,
      name: "Ada",
      role: "student",
    })).toEqual({
      avatar: "https://static.edusercontent.com/avatars/123.png",
      courseRole: "student",
      id: 1,
      name: "Ada",
      role: "student",
    });

    // CLI / core projection keeps documented isStarred, isWatched, vote, and users[id].avatar intact
    const detail = projectThreadDetail({
      answers: [],
      author: { avatar: "https://static.edusercontent.com/avatars/123.png", courseRole: "student", email: "", id: 1, name: "Ada", role: "student" },
      category: "General", comments: [], content: "", courseId: 100,
      createdAt: "", document: "Hi", id: 1, isAnonymous: false, isAnswered: false, isEndorsed: false,
      isLocked: false, isPinned: false, isPrivate: false, isSeen: true, isStarred: false, isWatched: null,
      metrics: { flagCount: 0, newReplyCount: 0, replyCount: 0, starCount: 0, uniqueViewCount: 0, unresolvedCount: 0, viewCount: 0, voteCount: 0 },
      number: 1, subcategory: "", subsubcategory: "", title: "T", type: "post", updatedAt: "", userId: 1, vote: 0,
    });
    expect(detail).toMatchObject({ isStarred: false, isWatched: null, vote: 0 });
    expect((detail.users as Record<string, Record<string, unknown>>)["1"]?.avatar).toBe(
      "https://static.edusercontent.com/avatars/123.png"
    );

    // Public edCatalog list_threads keeps resolved numeric courseId on every row
    const fetch = vi.fn<FetchLike>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/user") {
        return Response.json({
          courses: [{ course: { code: "CS101", id: 100, name: "Intro", status: "active" }, role: { role: "student" } }],
          user: { avatar: "https://static.edusercontent.com/avatars/123.png", course_role: "student", email: "a@b.c", id: 1, name: "Ada", role: "student" },
        });
      }
      if (path === "/api/courses/100/threads") {
        return Response.json({
          threads: [
            { category: "General", course_id: 100, id: 11, number: 1, title: "First", type: "post" },
            { category: "General", course_id: 100, id: 12, number: 2, title: "Second", type: "post" },
          ],
          users: [],
        });
      }
      const id = Number(path.split("/").pop());
      return Response.json({
        thread: {
          answers: [], category: "General", comments: [], content: "", course_id: 100,
          created_at: "", document: "Hi", id, is_starred: id === 2, is_watched: id === 2 ? true : false,
          number: id, title: "T", type: "post", user_id: 1, vote: id === 2 ? 1 : 0,
        },
        users: [{ avatar: "https://static.edusercontent.com/avatars/123.png", course_role: "student", id: 1, name: "Ada", role: "student" }],
      });
    });
    const edClient = new EdClient({ fetch, token: "t" });
    const listThreadsOp = edCatalog.operations.find((op) => op.name === "list_threads")!;
    const coreRows = await listThreadsOp.run(edClient, { courseId: "CS101", limit: 10, offset: 0, sort: "new" }) as Array<Record<string, unknown>>;
    expect(coreRows[0]?.courseId).toBe(100);
    expect(coreRows[1]?.courseId).toBe(100);

    // MCP serializer compacts avatars, default interaction flags, and redundant per-row courseId
    const client = await connectServer(
      createEdMcpServer({ canWrite: () => false, getClient: () => edClient })
    );
    const defaultRes = await client.callTool({ arguments: { threadId: 1 }, name: "get_thread" });
    const defaultParsed = JSON.parse((defaultRes.content as Array<{ text: string }>)[0]!.text);
    expect(defaultParsed).not.toHaveProperty("isStarred");
    expect(defaultParsed).not.toHaveProperty("isWatched");
    expect(defaultParsed).not.toHaveProperty("vote");
    expect(defaultParsed.users["1"]).not.toHaveProperty("avatar");

    const activeRes = await client.callTool({ arguments: { threadId: 2 }, name: "get_thread" });
    const activeParsed = JSON.parse((activeRes.content as Array<{ text: string }>)[0]!.text);
    expect(activeParsed).toMatchObject({ isStarred: true, isWatched: true, vote: 1 });

    // Numeric courseId omits redundant courseId on all MCP rows; code lookup preserves it on row 0 and omits repeats
    const mcpNumRows = JSON.parse(
      ((await client.callTool({ arguments: { courseId: 100 }, name: "list_threads" })).content as Array<{ text: string }>)[0]!.text
    ) as Array<Record<string, unknown>>;
    expect(mcpNumRows[0]).not.toHaveProperty("courseId");
    expect(mcpNumRows[1]).not.toHaveProperty("courseId");

    const mcpCodeRows = JSON.parse(
      ((await client.callTool({ arguments: { courseId: "CS101" }, name: "list_threads" })).content as Array<{ text: string }>)[0]!.text
    ) as Array<Record<string, unknown>>;
    expect(mcpCodeRows[0]?.courseId).toBe(100);
    expect(mcpCodeRows[1]).not.toHaveProperty("courseId");
  });

  it("caps show_forum_catchup text at 40 fresh threads while keeping full view for widget UI", async () => {
    const now = Date.now();
    const fetch = vi.fn<FetchLike>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/user") {
        return Response.json({
          courses: [{ course: { code: "CS101", id: 100, name: "CS" }, role: { role: "student" } }],
          user: { id: 1, name: "Ada" },
        });
      }
      const off = Number(new URL(String(input)).searchParams.get("offset") || 0);
      if (off >= 100) return Response.json({ threads: [] });
      return Response.json({
        threads: Array.from({ length: 80 }, (_, i) => ({
          category: "General",
          created_at: new Date(now - i * 60_000).toISOString(),
          document: "Body",
          id: i + 1,
          is_seen: false,
          number: i + 1,
          title: `Thread ${i + 1}`,
          type: "question",
        })),
      });
    });

    const result = await buildForumCatchup(new EdClient({ fetch, token: "t" }), 100, 14);
    expect((result.view.threads as unknown[]).length).toBe(80);
    expect(result.text).toContain("...and 40 more threads");
    expect(result.text.split("\n").length).toBe(42);
  });

  it("emits compact single-line JSON errors when stderr is non-TTY", () => {
    const reported = reportJsonError(new Error("boom"));
    expect(reported.text.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(reported.text)).toMatchObject({ ok: false, error: { message: "boom" } });
  });

  it("preserves ZWJ/ZWNJ sequences in prose and keeps inline/fenced code whitespace and boundary newlines verbatim", () => {
    const xml =
      "<document>" +
      "<paragraph>Engineer \u{1F469}\u200D\u{1F4BB} script\u200Cword\u200B\uFEFF\u00AD   \nnext line   </paragraph>" +
      "<paragraph>Inline <code>a\u00a0b   \nc\u200B   </code> after</paragraph>" +
      "<pre>const a = 1;   \n\n\nconst b = \"x\u00a0y\u200B\";   </pre>" +
      "<pre>\n\nfirst\n\n</pre>" +
      "</document>";

    const rendered = renderEdXmlToMarkdown(xml);
    expect(rendered).toBe(
      "Engineer \u{1F469}\u200D\u{1F4BB} script\u200Cword\nnext line\n\n" +
      "Inline `a\u00a0b   \nc\u200B   ` after\n\n" +
      "```\nconst a = 1;   \n\n\nconst b = \"x\u00a0y\u200B\";   \n```\n\n" +
      "```\n\n\nfirst\n\n\n```"
    );
  });

  it("uses positional 1-based slide numbers consistently and rejects reversed or out-of-range slide slices", () => {
    const zeroBasedLesson = {
      availableAt: "",
      courseId: 100,
      createdAt: "",
      dueAt: "",
      id: 7002,
      isHidden: false,
      isTimed: false,
      isUnlisted: false,
      kind: "content",
      lockedAt: "",
      moduleId: 1,
      moduleName: "Week 1",
      number: 1,
      openable: true,
      openableWithoutAttempt: false,
      outline: "",
      slideCount: 3,
      // 0-based slide indices [0, 1, 2] MUST map to positional 1, 2, 3 (never duplicate 1, 1, 2!)
      slides: [
        { content: "Body one", courseId: 100, fileUrl: "", id: 21, index: 0, isHidden: false, lessonId: 7002, status: "completed", title: "", type: "document" },
        { content: "Body two", courseId: 100, fileUrl: "", id: 22, index: 1, isHidden: false, lessonId: 7002, status: "attempted", title: "Second", type: "quiz" },
        { content: "Body three", courseId: 100, fileUrl: "", id: 23, index: 2, isHidden: false, lessonId: 7002, status: "unattempted", title: "", type: "document" },
      ],
      solutionsAt: "",
      state: "active",
      status: "attempted",
      submittedAt: "",
      title: "Zero-Indexed Slides",
      type: "general",
      updatedAt: "",
    };

    const outlineMd = lessonToMarkdown(zeroBasedLesson, { outline: true });
    expect(outlineMd).toContain("- 1. Slide 1 (slide 21, document, completed)");
    expect(outlineMd).toContain("- 2. Second (slide 22, quiz, attempted)");
    expect(outlineMd).toContain("- 3. Slide 3 (slide 23, document, unattempted)");

    const slicedMd = lessonToMarkdown(zeroBasedLesson, { fromSlide: 2, toSlide: 3 });
    expect(slicedMd).toContain("Showing slides 2-3 of 3.");
    expect(slicedMd).toContain("### 2. Second");
    expect(slicedMd).toContain("### 3. Slide 3");
    expect(slicedMd).not.toContain("### 1.");

    const slicedOutlineMd = lessonToMarkdown(zeroBasedLesson, { fromSlide: 2, outline: true, toSlide: 3 });
    expect(slicedOutlineMd).toContain("## Slides (2-3 of 3)");
    expect(slicedOutlineMd).not.toContain("- 1.");
    expect(slicedOutlineMd).toContain("- 2. Second");

    // Reversed, out-of-range toSlide, and out-of-range with --outline MUST all throw EdInputError
    expect(() => lessonToMarkdown(zeroBasedLesson, { fromSlide: 3, toSlide: 1 })).toThrow(EdInputError);
    expect(() => lessonToMarkdown(zeroBasedLesson, { fromSlide: 10 })).toThrow(EdInputError);
    expect(() => lessonToMarkdown(zeroBasedLesson, { fromSlide: 1, toSlide: 99 })).toThrow(EdInputError);
    expect(() => lessonToMarkdown(zeroBasedLesson, { fromSlide: 99, outline: true })).toThrow(EdInputError);
    expect(() => lessonToMarkdown(zeroBasedLesson, { outline: true, toSlide: 99 })).toThrow(EdInputError);
  });

  it("gates both HTML show_* tools and teach_lesson prompt on MCP App HTML MIME type in auto mode", async () => {
    const edClient = new EdClient({ fetch: vi.fn<FetchLike>(), token: "t" });
    vi.stubEnv("EDSTEM_WIDGETS", "");

    // Client advertises io.modelcontextprotocol/ui but ONLY supports SVG, not text/html;profile=mcp-app
    const svgOnly = await connectServer(createStdioEdMcpServer(edClient), {
      extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["image/svg+xml"] } },
    });
    const svgToolNames = (await svgOnly.listTools()).tools.map((t) => t.name);
    expect(svgToolNames.some((n) => n.startsWith("show_"))).toBe(false);
    const svgPrompts = (await svgOnly.listPrompts()).prompts.map((p) => p.name);
    expect(svgPrompts).not.toContain("teach_lesson");
    expect(svgPrompts).toContain("triage_unanswered");
    // Direct getPrompt("teach_lesson") adapts without requiring hidden show_lesson_guide
    const fallbackPrompt = await svgOnly.getPrompt({
      arguments: { courseId: "100", lesson: "Week 1" },
      name: "teach_lesson",
    });
    const fallbackText = (fallbackPrompt.messages[0]?.content as { text: string }).text;
    expect(fallbackText).not.toContain("show_lesson_guide");

    // Client advertises io.modelcontextprotocol/ui with no mimeTypes array
    const noMimes = await connectServer(createStdioEdMcpServer(edClient), {
      extensions: { "io.modelcontextprotocol/ui": {} },
    });
    const noMimeNames = (await noMimes.listTools()).tools.map((t) => t.name);
    expect(noMimeNames.some((n) => n.startsWith("show_"))).toBe(false);
    expect((await noMimes.listPrompts()).prompts.map((p) => p.name)).not.toContain("teach_lesson");

    // Client advertising HTML MCP App MIME type receives teach_lesson with show_lesson_guide
    const htmlHost = await connectServer(createStdioEdMcpServer(edClient), {
      extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
    });
    expect((await htmlHost.listPrompts()).prompts.map((p) => p.name)).toContain("teach_lesson");
    const widgetPrompt = await htmlHost.getPrompt({
      arguments: { courseId: "100", lesson: "Week 1" },
      name: "teach_lesson",
    });
    expect((widgetPrompt.messages[0]?.content as { text: string }).text).toContain("show_lesson_guide");
  });

  it("preserves slideIndex in compact list_lesson_files MCP output", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(Response.json({
      lesson: {
        id: 7001,
        slides: [{
          file_url: "https://static.edusercontent.com/files/slides.pdf",
          id: 10,
          index: 3,
          title: "Workshop Slides",
          type: "pdf",
        }],
        title: "Workshop",
      },
    }));
    const client = await connectServer(
      createEdMcpServer({ canWrite: () => false, getClient: () => new EdClient({ fetch, token: "t" }) })
    );
    const result = await client.callTool({ arguments: { lessonId: 7001 }, name: "list_lesson_files" });
    const textBlock = (result.content as Array<{ text?: string; type: string }>).find((c) => c.type === "text");
    expect(JSON.parse(textBlock?.text ?? "[]")).toEqual([
      expect.objectContaining({ filename: "Workshop Slides.pdf", slideId: 10, slideIndex: 3 }),
    ]);
  });
});
