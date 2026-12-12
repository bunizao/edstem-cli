import { afterEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import worker, { type WorkerEnv } from "../../src/worker.js";
import { startFakeEdServer } from "../remote/support/fake-ed-server.js";

const MODERN_PROTOCOL_VERSION = "2026-07-28";
const CLIENT_META = {
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": {
    name: "worker-test",
    version: "1.0.0"
  },
  "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION
};

describe("Cloudflare Worker MCP", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("rejects MCP requests without a static credential", async () => {
    const response = await fetchWorker(
      modernRequest("tools/list", {
        _meta: CLIENT_META
      }),
      { ED_API_BASE_URL: "https://edstem.org/api/" }
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
    expect(await response.json() as any).toEqual({
      error: "unauthorized",
      error_description: "Bearer token or X-API-Key is required."
    });
  });

  it("serves modern stateless requests with a Bearer access token", async () => {
    const fakeEd = await startFakeEdServer([
      {
        courses: [
          {
            course: {
              code: "COMP101",
              id: 1,
              name: "Intro",
              session: "S1",
              status: "active",
              year: "2026"
            },
            role: { role: "student" }
          }
        ],
        token: "ed-access-token",
        user: {
          avatar: "",
          course_role: "student",
          email: "ada@example.com",
          id: 101,
          name: "Ada",
          role: "student"
        }
      }
    ]);
    cleanups.push(fakeEd.close);
    const env = { ED_API_BASE_URL: fakeEd.baseUrl };

    const discoverResponse = await fetchWorker(
      modernRequest(
        "server/discover",
        { _meta: CLIENT_META },
        { Authorization: "Bearer ed-access-token" }
      ),
      env
    );
    expect(discoverResponse.status).toBe(200);
    expect(discoverResponse.headers.get("mcp-session-id")).toBeNull();
    const discoverPayload = await discoverResponse.json() as any;
    expect(discoverPayload.result.supportedVersions).toContain(MODERN_PROTOCOL_VERSION);
    expect(discoverPayload.result.resultType).toBe("complete");

    const listResponse = await fetchWorker(
      modernRequest(
        "tools/list",
        { _meta: CLIENT_META },
        { Authorization: "Bearer ed-access-token" }
      ),
      env
    );
    expect(listResponse.status).toBe(200);
    expect(listResponse.headers.get("mcp-session-id")).toBeNull();
    const listPayload = await listResponse.json() as any;
    expect(listPayload.result.tools.some((tool: any) => tool.name === "list_courses")).toBe(true);

    const minimal = await fetchWorker(
      modernRequest("tools/list", { _meta: CLIENT_META }, { Authorization: "Bearer ed-access-token" }),
      { ...env, EDSTEM_MCP_PROFILE: "minimal" }
    );
    const limited = await minimal.json() as { result: { tools: { name: string }[] } };
    expect(limited.result.tools).toHaveLength(6);
    expect(limited.result.tools.some(tool => tool.name === "get_thread_stats")).toBe(false);

    const callResponse = await fetchWorker(
      modernRequest(
        "tools/call",
        {
          _meta: CLIENT_META,
          arguments: { includeArchived: false },
          name: "list_courses"
        },
        {
          Authorization: "Bearer ed-access-token",
          "Mcp-Name": "list_courses"
        }
      ),
      env
    );
    expect(callResponse.status).toBe(200);
    const callPayload = await callResponse.json() as any;
    expect(JSON.parse(callPayload.result.content[0].text)[0].name).toBe("Intro");
  });

  it("accepts X-API-Key and rejects invalid Ed credentials", async () => {
    const fakeEd = await startFakeEdServer([
      {
        courses: [],
        token: "valid-api-key",
        user: {
          avatar: "",
          course_role: "student",
          email: "ada@example.com",
          id: 101,
          name: "Ada",
          role: "student"
        }
      }
    ]);
    cleanups.push(fakeEd.close);
    const env = { ED_API_BASE_URL: fakeEd.baseUrl };

    const accepted = await fetchWorker(
      modernRequest("tools/list", { _meta: CLIENT_META }, { "X-API-Key": "valid-api-key" }),
      env
    );
    expect(accepted.status).toBe(200);

    const rejected = await fetchWorker(
      modernRequest("tools/list", { _meta: CLIENT_META }, { "X-API-Key": "invalid" }),
      env
    );
    expect(rejected.status).toBe(401);
    expect(await rejected.json() as any).toEqual({
      error: "invalid_token",
      error_description: "The Ed access token or API key is invalid."
    });
  });

  it("keeps 2025 Streamable HTTP clients working without a session", async () => {
    const fakeEd = await startFakeEdServer([
      {
        courses: [
          {
            course: {
              code: "COMP101",
              id: 1,
              name: "Legacy Compatible",
              session: "S1",
              status: "active",
              year: "2026"
            },
            role: { role: "student" }
          }
        ],
        token: "legacy-token",
        user: {
          avatar: "",
          course_role: "student",
          email: "ada@example.com",
          id: 101,
          name: "Ada",
          role: "student"
        }
      }
    ]);
    cleanups.push(fakeEd.close);

    const server = Bun.serve({
      fetch: (request) => worker.fetch(
        request,
        { ED_API_BASE_URL: fakeEd.baseUrl },
        executionContext()
      ),
      port: 0
    });
    cleanups.push(async () => server.stop(true));

    const client = new Client({ name: "legacy-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${server.port}/mcp`),
      {
        requestInit: {
          headers: { Authorization: "Bearer legacy-token" }
        }
      }
    );
    await client.connect(transport);
    cleanups.push(async () => client.close());

    const result = await client.callTool({
      arguments: { includeArchived: false },
      name: "list_courses"
    });
    const content = result.content as Array<{ text?: string; type: string }>;
    const text = content.find((part) => part.type === "text")?.text || "[]";
    expect(JSON.parse(text)[0].name).toBe("Legacy Compatible");
  });
});

describe("Cloudflare Worker token verification cache", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("verifies a token once and reuses the cached identity", async () => {
    const fakeEd = await startFakeEdServer([edUser("cache-hit-token")]);
    cleanups.push(fakeEd.close);
    const verifications = countUserFetches(cleanups);
    const env = { ED_API_BASE_URL: fakeEd.baseUrl };

    const first = await fetchWorker(listToolsRequest("cache-hit-token"), env);
    expect(first.status).toBe(200);
    expect(verifications.count).toBe(1);

    const second = await fetchWorker(listToolsRequest("cache-hit-token"), env);
    expect(second.status).toBe(200);
    expect(verifications.count).toBe(1);
  });

  it("verifies each distinct token", async () => {
    const fakeEd = await startFakeEdServer([
      edUser("distinct-token-a"),
      edUser("distinct-token-b", 102)
    ]);
    cleanups.push(fakeEd.close);
    const verifications = countUserFetches(cleanups);
    const env = { ED_API_BASE_URL: fakeEd.baseUrl };

    expect((await fetchWorker(listToolsRequest("distinct-token-a"), env)).status).toBe(200);
    expect((await fetchWorker(listToolsRequest("distinct-token-b"), env)).status).toBe(200);
    expect(verifications.count).toBe(2);
  });

  it("re-verifies once the cached entry expires", async () => {
    const fakeEd = await startFakeEdServer([edUser("expiring-token")]);
    cleanups.push(fakeEd.close);
    const verifications = countUserFetches(cleanups);
    const env = {
      ED_API_BASE_URL: fakeEd.baseUrl,
      MCP_TOKEN_CACHE_TTL_SECONDS: "0.05"
    };

    expect((await fetchWorker(listToolsRequest("expiring-token"), env)).status).toBe(200);
    expect(verifications.count).toBe(1);

    await Bun.sleep(80);

    expect((await fetchWorker(listToolsRequest("expiring-token"), env)).status).toBe(200);
    expect(verifications.count).toBe(2);
  });

  it("disables caching when the TTL is zero", async () => {
    const fakeEd = await startFakeEdServer([edUser("uncached-token")]);
    cleanups.push(fakeEd.close);
    const verifications = countUserFetches(cleanups);
    const env = {
      ED_API_BASE_URL: fakeEd.baseUrl,
      MCP_TOKEN_CACHE_TTL_SECONDS: "0"
    };

    expect((await fetchWorker(listToolsRequest("uncached-token"), env)).status).toBe(200);
    expect((await fetchWorker(listToolsRequest("uncached-token"), env)).status).toBe(200);
    expect(verifications.count).toBe(2);
  });

  it("never caches a rejected token", async () => {
    const fakeEd = await startFakeEdServer([edUser("known-token")]);
    cleanups.push(fakeEd.close);
    const verifications = countUserFetches(cleanups);
    const env = { ED_API_BASE_URL: fakeEd.baseUrl };

    expect((await fetchWorker(listToolsRequest("bogus-token"), env)).status).toBe(401);
    expect((await fetchWorker(listToolsRequest("bogus-token"), env)).status).toBe(401);
    expect(verifications.count).toBe(2);
  });

  it("drops the cached entry when a tool call hits an expired token", async () => {
    const fakeEd = await startFakeEdServer([edUser("revoked-token")]);
    cleanups.push(fakeEd.close);
    const env = { ED_API_BASE_URL: fakeEd.baseUrl };

    expect((await fetchWorker(listToolsRequest("revoked-token"), env)).status).toBe(200);

    fakeEd.revokeToken("revoked-token");

    const toolCall = await fetchWorker(
      modernRequest(
        "tools/call",
        {
          _meta: CLIENT_META,
          arguments: { includeArchived: false },
          name: "list_courses"
        },
        {
          Authorization: "Bearer revoked-token",
          "Mcp-Name": "list_courses"
        }
      ),
      env
    );
    expect(toolCall.status).toBe(200);
    const toolPayload = await toolCall.json() as any;
    expect(toolPayload.result.content[0].text).toContain("EDSTEM_REAUTH_REQUIRED");

    const afterEviction = await fetchWorker(listToolsRequest("revoked-token"), env);
    expect(afterEviction.status).toBe(401);
  });

  it("reuses UserWithCourses from verifyEdToken on cold tool calls without a second /api/user request", async () => {
    const fakeEd = await startFakeEdServer([edUser("cold-single-fetch-token")]);
    cleanups.push(fakeEd.close);
    const verifications = countUserFetches(cleanups);
    const env = { ED_API_BASE_URL: fakeEd.baseUrl };

    const res = await fetchWorker(
      modernRequest(
        "tools/call",
        {
          _meta: CLIENT_META,
          arguments: { includeArchived: false },
          name: "list_courses"
        },
        {
          Authorization: "Bearer cold-single-fetch-token",
          "Mcp-Name": "list_courses"
        }
      ),
      env
    );
    expect(res.status).toBe(200);
    expect(verifications.count).toBe(1);
  });

  it("isolates verified token cache entries by ED_API_BASE_URL across regions", async () => {
    const fakeEdA = await startFakeEdServer([edUser("region-scoped-token", 101)]);
    const fakeEdB = await startFakeEdServer([edUser("other-region-token", 202)]);
    cleanups.push(fakeEdA.close, fakeEdB.close);

    // Valid on region A -> cached under region A's apiBaseUrl
    const okA = await fetchWorker(listToolsRequest("region-scoped-token"), { ED_API_BASE_URL: fakeEdA.baseUrl });
    expect(okA.status).toBe(200);

    // Same token against region B (where it is invalid) MUST NOT hit region A's cache!
    const failB = await fetchWorker(listToolsRequest("region-scoped-token"), { ED_API_BASE_URL: fakeEdB.baseUrl });
    expect(failB.status).toBe(401);
  });

  it("attaches CORS headers alongside WWW-Authenticate on early 401 responses", async () => {
    const res = await fetchWorker(
      modernRequest("tools/list", { _meta: CLIENT_META }, { Origin: "https://app.example.com" }),
      { ED_API_BASE_URL: "https://edstem.org/api/" }
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");

    const restricted = await fetchWorker(
      modernRequest("tools/list", { _meta: CLIENT_META }, { Origin: "https://allowed.example.com" }),
      { ED_API_BASE_URL: "https://edstem.org/api/", MCP_ALLOWED_ORIGIN_HOSTNAMES: "allowed.example.com" }
    );
    expect(restricted.status).toBe(401);
    expect(restricted.headers.get("access-control-allow-origin")).toBe("https://allowed.example.com");

    const blocked = await fetchWorker(
      modernRequest("tools/list", { _meta: CLIENT_META }, { Origin: "https://evil.example.com" }),
      { ED_API_BASE_URL: "https://edstem.org/api/", MCP_ALLOWED_ORIGIN_HOSTNAMES: "allowed.example.com" }
    );
    expect(blocked.status).toBe(401);
    expect(blocked.headers.get("access-control-allow-origin")).toBeNull();

    // Extension wildcard allowlists (moz-extension://*, chrome-extension://*) must match preflight on early 401/503
    const mozExt401 = await fetchWorker(
      modernRequest("tools/list", { _meta: CLIENT_META }, { Origin: "moz-extension://1234-abcd" }),
      {
        ED_API_BASE_URL: "https://edstem.org/api/",
        MCP_ALLOWED_ORIGIN_HOSTNAMES: "moz-extension://*,chrome-extension://*",
      }
    );
    expect(mozExt401.status).toBe(401);
    expect(mozExt401.headers.get("www-authenticate")).toContain("Bearer");
    expect(mozExt401.headers.get("access-control-allow-origin")).toBe("moz-extension://1234-abcd");
    expect(mozExt401.headers.get("vary")).toContain("Origin");

    const brokenEd = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("upstream down", { status: 500 });
      }
    });
    cleanups.push(async () => { brokenEd.stop(true); });
    const chromeExt503 = await fetchWorker(
      modernRequest(
        "tools/list",
        { _meta: CLIENT_META },
        { Authorization: "Bearer some-token", Origin: "chrome-extension://ghijklmnop" }
      ),
      {
        ED_API_BASE_URL: `http://127.0.0.1:${brokenEd.port}/api/`,
        MCP_ALLOWED_ORIGIN_HOSTNAMES: "moz-extension://*,chrome-extension://*",
      }
    );
    expect(chromeExt503.status).toBe(503);
    expect(chromeExt503.headers.get("access-control-allow-origin")).toBe("chrome-extension://ghijklmnop");

    // MCP_ALLOWED_ORIGIN_HOSTNAMES="*" must match between main MCP handler (200) and early 401 (ACAO: *)
    const fakeEdWild = await startFakeEdServer([edUser("wildcard-origin-token")]);
    cleanups.push(fakeEdWild.close);
    const wildEnv = {
      ED_API_BASE_URL: fakeEdWild.baseUrl,
      MCP_ALLOWED_ORIGIN_HOSTNAMES: "*",
    };
    const wild401 = await fetchWorker(
      modernRequest("tools/list", { _meta: CLIENT_META }, { Origin: "https://any-app.example.com" }),
      wildEnv
    );
    expect(wild401.status).toBe(401);
    expect(wild401.headers.get("access-control-allow-origin")).toBe("*");

    const wild200 = await fetchWorker(
      modernRequest(
        "tools/list",
        { _meta: CLIENT_META },
        { Authorization: "Bearer wildcard-origin-token", Origin: "https://any-app.example.com" }
      ),
      wildEnv
    );
    expect(wild200.status).toBe(200);
  });

  it("invalidates replacement client read caches when a paused write finishes across client TTL expiry", async () => {
    let threadVersion = 1;
    let threadFetches = 0;
    let replyStarted!: () => void;
    const replyStartedP = new Promise<void>((r) => { replyStarted = r; });
    let releaseReply!: () => void;
    const replyGate = new Promise<void>((r) => { releaseReply = r; });

    const fakeEd = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/user") {
          return Response.json({
            courses: [{ course: { code: "CS101", id: 100, name: "Intro", status: "active" }, role: { role: "student" } }],
            user: { avatar: "", course_role: "student", email: "ada@example.com", id: 101, name: "Ada", role: "student" },
          });
        }
        if (url.pathname === "/api/threads/500" && req.method === "GET") {
          threadFetches += 1;
          return Response.json({
            thread: {
              answers: [], category: "General", comments: [], content: "", course_id: 100,
              created_at: "2026-09-01T00:00:00Z", document: `Body v${threadVersion}`, id: 500,
              number: 1, title: `Title v${threadVersion}`, type: "post", user_id: 101,
            },
            users: [{ course_role: "student", email: "ada@example.com", id: 101, name: "Ada" }],
          });
        }
        if (url.pathname === "/api/threads/500/comments" && req.method === "POST") {
          replyStarted();
          await replyGate;
          threadVersion = 2;
          return Response.json({
            comment: { content: "", created_at: "2026-09-02T00:00:00Z", document: "Reply", id: 701, thread_id: 500, type: "comment", user_id: 101 },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    cleanups.push(async () => { fakeEd.stop(true); });

    // Very short client TTL (50ms) so the cached EdClient rotates while reply_thread is paused
    const env = {
      ED_API_BASE_URL: `http://127.0.0.1:${fakeEd.port}/api/`,
      MCP_ALLOW_POSTING: "1",
      MCP_TOKEN_CACHE_TTL_SECONDS: "0.05",
    };
    const token = "paused-write-rotation-token";

    // Start paused reply_thread on client #1
    const replyPromise = fetchWorker(
      modernRequest(
        "tools/call",
        { _meta: CLIENT_META, arguments: { as: "comment", body: "Reply", threadId: 500 }, name: "reply_thread" },
        { Authorization: `Bearer ${token}`, "Mcp-Name": "reply_thread" }
      ),
      env
    );
    await replyStartedP;

    // Wait past client #1's 50ms TTL, then issue a read_thread that creates replacement client #2 and caches v1
    await new Promise((r) => setTimeout(r, 80));
    const readV1 = await fetchWorker(
      modernRequest(
        "tools/call",
        { _meta: CLIENT_META, arguments: { threadId: 500 }, name: "read_thread" },
        { Authorization: `Bearer ${token}`, "Mcp-Name": "read_thread" }
      ),
      env
    );
    expect(readV1.status).toBe(200);
    expect(await readV1.text()).toContain("Title v1");
    expect(threadFetches).toBe(1);

    // Finish reply_thread on old client #1 -> MUST invalidate replacement client #2's cache too!
    releaseReply();
    const replyRes = await replyPromise;
    expect(replyRes.status).toBe(200);

    // Immediate next read_thread on client #2 MUST NOT serve stale v1; it must fetch live v2
    const readV2 = await fetchWorker(
      modernRequest(
        "tools/call",
        { _meta: CLIENT_META, arguments: { threadId: 500 }, name: "read_thread" },
        { Authorization: `Bearer ${token}`, "Mcp-Name": "read_thread" }
      ),
      env
    );
    expect(readV2.status).toBe(200);
    expect(await readV2.text()).toContain("Title v2");
    expect(threadFetches).toBe(2);
  });
});

function edUser(token: string, id = 101) {
  return {
    courses: [],
    token,
    user: {
      avatar: "",
      course_role: "student",
      email: `user-${id}@example.com`,
      id,
      name: "Ada",
      role: "student"
    }
  };
}

function listToolsRequest(token: string): Request {
  return modernRequest(
    "tools/list",
    { _meta: CLIENT_META },
    { Authorization: `Bearer ${token}` }
  );
}

function countUserFetches(cleanups: Array<() => Promise<void>>): { count: number } {
  const counter = { count: 0 };
  const original = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: any) => {
    const url = typeof input === "string" ? input : input?.url ?? String(input);
    if (url.endsWith("/api/user")) {
      counter.count += 1;
    }
    return original(input, init);
  }) as typeof fetch;
  cleanups.push(async () => {
    globalThis.fetch = original;
  });
  return counter;
}

function modernRequest(
  method: string,
  params: Record<string, unknown>,
  headers: HeadersInit = {}
): Request {
  return new Request("https://edstem-mcp.example.workers.dev/mcp", {
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
    headers: {
      "Content-Type": "application/json",
      Host: "edstem-mcp.example.workers.dev",
      "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...headers
    },
    method: "POST"
  });
}

function fetchWorker(request: Request, env: WorkerEnv): Promise<Response> {
  return worker.fetch(request, env, executionContext());
}

function executionContext(): ExecutionContext {
  return {
    passThroughOnException() {},
    waitUntil() {}
  } as unknown as ExecutionContext;
}
