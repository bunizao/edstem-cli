import { request as httpRequest } from "node:http";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { describe, expect, it } from "bun:test";

import { startFakeEdServer } from "../support/fake-ed-server.js";
import { startAppServer } from "../support/start-app-server.js";
import { createTestRuntime, issueAccessToken, upsertTestUser } from "../support/test-runtime.js";

const CLIENT_META = {
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "perf-test", version: "1.0.0" },
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
};

function rawHttpPost(
  url: string,
  headers: Record<string, string>,
  body: string
): Promise<{ acao: string; body: Buffer; encoding: string; status: number; vary: string }> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        headers: {
          ...headers,
          "Content-Length": String(Buffer.byteLength(body)),
        },
        hostname: parsed.hostname,
        method: "POST",
        path: `${parsed.pathname}${parsed.search}`,
        port: parsed.port,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            acao: String(res.headers["access-control-allow-origin"] ?? ""),
            body: Buffer.concat(chunks),
            encoding: String(res.headers["content-encoding"] ?? ""),
            status: res.statusCode ?? 0,
            vary: String(res.headers.vary ?? ""),
          });
        });
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("remote MCP performance optimizations", () => {
  it("compresses large MCP responses with br and gzip and shrinks widget resource >4x", async () => {
    const fakeEd = await startFakeEdServer([
      {
        courses: [
          {
            course: { code: "CS101", id: 100, name: "Intro", session: "S1", status: "active", year: "2026" },
            role: { role: "student" },
          },
        ],
        token: "ed-token-compress",
        user: { avatar: "", course_role: "student", email: "ada@example.com", id: 101, name: "Ada", role: "student" },
      },
    ]);
    const { runtime, cleanup } = await createTestRuntime({ apiBaseUrl: fakeEd.baseUrl });
    const app = await startAppServer(runtime);

    try {
      const user = upsertTestUser(runtime, { email: "ada@example.com", id: 101, name: "Ada" });
      await runtime.credentials.connect(user.id, "ed-token-compress");
      const accessToken = issueAccessToken(runtime, {
        scopes: ["mcp:tools.read"],
        userId: user.id,
        username: user.email,
      });

      const body = JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "resources/read",
        params: { _meta: CLIENT_META, uri: "ui://edstem/widget.html" },
      });
      const baseHeaders = {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "resources/read",
        "Mcp-Name": "ui://edstem/widget.html",
      };

      const plain = await rawHttpPost(`${app.baseUrl}/mcp`, { ...baseHeaders, "Accept-Encoding": "identity" }, body);
      expect(plain.status).toBe(200);
      expect(plain.encoding).toBe("");
      expect(plain.vary).toContain("Accept-Encoding");

      // Explicit q=0 rejections must be honored
      const rejectedAll = await rawHttpPost(`${app.baseUrl}/mcp`, { ...baseHeaders, "Accept-Encoding": "br;q=0, gzip;q=0" }, body);
      expect(rejectedAll.status).toBe(200);
      expect(rejectedAll.encoding).toBe("");
      expect(rejectedAll.vary).toContain("Accept-Encoding");

      const brRejectedGzipOk = await rawHttpPost(`${app.baseUrl}/mcp`, { ...baseHeaders, "Accept-Encoding": "br;q=0, gzip;q=1" }, body);
      expect(brRejectedGzipOk.status).toBe(200);
      expect(brRejectedGzipOk.encoding).toBe("gzip");
      expect(brRejectedGzipOk.vary).toContain("Accept-Encoding");

      const gzipHigherQ = await rawHttpPost(`${app.baseUrl}/mcp`, { ...baseHeaders, "Accept-Encoding": "br;q=0.2, gzip;q=0.9" }, body);
      expect(gzipHigherQ.status).toBe(200);
      expect(gzipHigherQ.encoding).toBe("gzip");

      // Explicit identity preference over compressed coding
      const preferIdentity = await rawHttpPost(`${app.baseUrl}/mcp`, { ...baseHeaders, "Accept-Encoding": "br;q=0.2, identity;q=1" }, body);
      expect(preferIdentity.status).toBe(200);
      expect(preferIdentity.encoding).toBe("");
      expect(preferIdentity.vary).toContain("Accept-Encoding");

      // Rejecting all encodings including identity returns 406 Not Acceptable WITH CORS headers
      const notAcceptable = await rawHttpPost(`${app.baseUrl}/mcp`, { ...baseHeaders, "Accept-Encoding": "br;q=0, gzip;q=0, identity;q=0" }, body);
      expect(notAcceptable.status).toBe(406);
      expect(notAcceptable.acao).toBe("*");
      expect(notAcceptable.vary).toContain("Accept-Encoding");

      // Static OAuth metadata emits consistent weak ETag across 200 and 304,
      // AND conditional requests with unacceptable Accept-Encoding still return 406 (not 304)
      const meta200 = await fetch(`${app.baseUrl}/.well-known/oauth-authorization-server`);
      const etag200 = meta200.headers.get("etag");
      expect(etag200).toMatch(/^W\/"/);
      const meta304 = await fetch(`${app.baseUrl}/.well-known/oauth-authorization-server`, {
        headers: { "If-None-Match": etag200! },
      });
      expect(meta304.status).toBe(304);
      expect(meta304.headers.get("etag")).toBe(etag200);

      const meta406 = await fetch(`${app.baseUrl}/.well-known/oauth-authorization-server`, {
        headers: { "Accept-Encoding": "*;q=0", "If-None-Match": etag200! },
      });
      expect(meta406.status).toBe(406);
      expect(meta406.headers.get("access-control-allow-origin")).toBe("*");

      // POST /token with unacceptable Accept-Encoding returns 406 BEFORE consuming the refresh token
      const registeredClient = await runtime.oauthProvider.clientsStore.registerClient!({
        grant_types: ["authorization_code", "refresh_token"],
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        token_endpoint_auth_method: "none",
      });
      runtime.store.saveRefreshToken("refresh-preserve-test", {
        clientId: registeredClient.client_id,
        displayName: user.email,
        expiresAt: Date.now() + 60 * 60 * 1000,
        issuedAt: Date.now(),
        scopes: ["mcp:tools.read"],
        userId: user.id,
        username: user.email,
      });
      const refreshForm = new URLSearchParams({
        client_id: registeredClient.client_id,
        grant_type: "refresh_token",
        refresh_token: "refresh-preserve-test",
      }).toString();
      const token406 = await rawHttpPost(
        `${app.baseUrl}/token`,
        {
          "Accept-Encoding": "*;q=0",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        refreshForm
      );
      expect(token406.status).toBe(406);
      expect(token406.acao).toBe("*");
      // Refresh token MUST still be intact and usable on retry
      const tokenRetry = await rawHttpPost(
        `${app.baseUrl}/token`,
        {
          "Accept-Encoding": "identity",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        refreshForm
      );
      expect(tokenRetry.status).toBe(200);
      expect(JSON.parse(tokenRetry.body.toString("utf8"))).toHaveProperty("access_token");

      // GET /authorize with unacceptable Accept-Encoding returns 406 WITH CORS headers
      const auth406 = await fetch(`${app.baseUrl}/authorize?client_id=${registeredClient.client_id}`, {
        headers: { "Accept-Encoding": "*;q=0" },
      });
      expect(auth406.status).toBe(406);
      expect(auth406.headers.get("access-control-allow-origin")).toBe("*");

      // POST /register returning 201 honors `gzip, identity;q=0` (never sends uncompressed 201 when identity;q=0)
      const regGzip = await rawHttpPost(
        `${app.baseUrl}/register`,
        {
          "Accept-Encoding": "gzip, identity;q=0",
          "Content-Type": "application/json",
        },
        JSON.stringify({
          client_name: "Gzip Test",
          grant_types: ["authorization_code"],
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        })
      );
      expect(regGzip.status).toBe(201);
      expect(regGzip.encoding).toBe("gzip");
      expect(regGzip.vary).toContain("Accept-Encoding");
      expect(JSON.parse(gunzipSync(regGzip.body).toString("utf8"))).toHaveProperty("client_id");

      // Legacy 2025 stateless MCP `text/event-stream` responses also honor `Accept-Encoding: gzip, identity;q=0`
      const legacySse = await rawHttpPost(
        `${app.baseUrl}/mcp`,
        {
          Accept: "application/json, text/event-stream",
          "Accept-Encoding": "gzip, identity;q=0",
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2025-03-26",
        },
        JSON.stringify({
          id: 99,
          jsonrpc: "2.0",
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "legacy-sse-test", version: "1.0.0" },
            protocolVersion: "2025-03-26",
          },
        })
      );
      expect(legacySse.status).toBe(200);
      expect(legacySse.encoding).toBe("gzip");
      expect(legacySse.vary).toContain("Accept-Encoding");
      const sseText = gunzipSync(legacySse.body).toString("utf8");
      expect(sseText).toContain('"protocolVersion"');

      const br = await rawHttpPost(`${app.baseUrl}/mcp`, { ...baseHeaders, "Accept-Encoding": "br, gzip" }, body);
      expect(br.status).toBe(200);
      expect(br.encoding).toBe("br");
      expect(br.vary).toContain("Accept-Encoding");
      expect(br.body.byteLength).toBeLessThan(plain.body.byteLength / 4);
      const brJson = JSON.parse(brotliDecompressSync(br.body).toString("utf8")) as {
        result: { contents: Array<{ text: string; uri: string }> };
      };
      expect(brJson.result.contents[0]?.uri).toBe("ui://edstem/widget.html");
      expect(brJson.result.contents[0]?.text.length).toBeGreaterThan(100_000);

      const gz = await rawHttpPost(`${app.baseUrl}/mcp`, { ...baseHeaders, "Accept-Encoding": "gzip" }, body);
      expect(gz.status).toBe(200);
      expect(gz.encoding).toBe("gzip");
      expect(gz.vary).toContain("Accept-Encoding");
      expect(gz.body.byteLength).toBeLessThan(plain.body.byteLength / 4);
      const gzJson = JSON.parse(gunzipSync(gz.body).toString("utf8")) as {
        result: { contents: Array<{ uri: string }> };
      };
      expect(gzJson.result.contents[0]?.uri).toBe("ui://edstem/widget.html");
    } finally {
      await app.close();
      await cleanup();
      await fakeEd.close();
    }
  });

  it("caches per-user Ed reads in memory across MCP tool calls and invalidates immediately on writes", async () => {
    let threadRequests = 0;
    const fakeEd = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/user") {
          return Response.json({
            courses: [
              {
                course: { code: "CS101", id: 100, name: "Intro", session: "S1", status: "active", year: "2026" },
                role: { role: "student" },
              },
            ],
            user: { avatar: "", course_role: "student", email: "ada@example.com", id: 101, name: "Ada", role: "student" },
          });
        }
        if (url.pathname === "/api/threads/500" && req.method === "GET") {
          threadRequests += 1;
          return Response.json({
            thread: {
              answers: [],
              category: "General",
              comments: [],
              content: "<document><paragraph>Hello</paragraph></document>",
              course_id: 100,
              created_at: "2026-09-01T00:00:00Z",
              document: "Hello",
              id: 500,
              number: 1,
              title: "Welcome",
              type: "post",
              user_id: 101,
            },
            users: [{ course_role: "student", email: "ada@example.com", id: 101, name: "Ada" }],
          });
        }
        if (url.pathname === "/api/threads/500/comments" && req.method === "POST") {
          return Response.json({
            comment: {
              content: "<document><paragraph>Thanks!</paragraph></document>",
              created_at: "2026-09-02T00:00:00Z",
              document: "Thanks!",
              id: 700,
              thread_id: 500,
              type: "comment",
              user_id: 101,
            },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const { runtime, cleanup } = await createTestRuntime({ apiBaseUrl: `http://127.0.0.1:${fakeEd.port}/api/` });
    const app = await startAppServer(runtime);

    try {
      const user = upsertTestUser(runtime, { email: "ada@example.com", id: 101, name: "Ada" });
      await runtime.credentials.connect(user.id, "ed-token-cache");
      const accessToken = issueAccessToken(runtime, {
        scopes: ["mcp:tools.read", "mcp:tools.write", "mcp:tools.post"],
        userId: user.id,
        username: user.email,
      });

      const callTool = async (name: string, args: Record<string, unknown>) => {
        const res = await fetch(`${app.baseUrl}/mcp`, {
          body: JSON.stringify({
            id: 1,
            jsonrpc: "2.0",
            method: "tools/call",
            params: { _meta: CLIENT_META, arguments: args, name },
          }),
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            "MCP-Protocol-Version": "2026-07-28",
            "Mcp-Method": "tools/call",
            "Mcp-Name": name,
          },
          method: "POST",
        });
        expect(res.status).toBe(200);
        const payload = await res.json() as { result?: { isError?: boolean } };
        expect(payload.result?.isError).not.toBe(true);
        return payload;
      };

      // Cold read hits Ed once; next 5 reads hit in-memory LRU cache (0 upstream calls)
      await callTool("read_thread", { threadId: 500 });
      expect(threadRequests).toBe(1);
      for (let i = 0; i < 5; i += 1) {
        await callTool("read_thread", { threadId: 500 });
      }
      expect(threadRequests).toBe(1);

      // Mutating write invalidates cached thread so subsequent read hits Ed again
      await callTool("reply_thread", { as: "comment", body: "Thanks!", threadId: 500 });
      await callTool("read_thread", { threadId: 500 });
      expect(threadRequests).toBe(2);

      // Cross-process SQLite revocation takes effect immediately (no 30s in-memory token cache)
      runtime.db.query("DELETE FROM oauth_access_tokens WHERE token = ?").run(accessToken);
      const revoked = await fetch(`${app.baseUrl}/mcp`, {
        body: JSON.stringify({
          id: 2,
          jsonrpc: "2.0",
          method: "tools/call",
          params: { _meta: CLIENT_META, arguments: { threadId: 500 }, name: "read_thread" },
        }),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": "read_thread",
        },
        method: "POST",
      });
      expect(revoked.status).toBe(401);
    } finally {
      await app.close();
      await cleanup();
      fakeEd.stop(true);
    }
  });

  it("fetches live lessons in mark_lessons_read instead of targeting stale cached list_lessons", async () => {
    let lessonsVersion = 1;
    const viewedLessons: number[] = [];
    const fakeEd = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/user") {
          return Response.json({
            courses: [{ course: { code: "CS101", id: 100, name: "Intro", session: "S1", status: "active", year: "2026" }, role: { role: "student" } }],
            user: { avatar: "", course_role: "student", email: "ada@example.com", id: 101, name: "Ada", role: "student" },
          });
        }
        if (url.pathname === "/api/courses/100/lessons") {
          return Response.json({
            lessons: lessonsVersion === 1
              ? [{ id: 10, module_id: 1, title: "Week 1 Lab" }]
              : [{ id: 20, module_id: 1, title: "Week 1 Lab" }],
            modules: [{ id: 1, name: "Week 1" }],
          });
        }
        if (url.pathname === "/api/lessons/20") {
          if (url.searchParams.get("view") === "1") viewedLessons.push(20);
          return Response.json({ lesson: { id: 20, slides: [], title: "Week 1 Lab" } });
        }
        if (url.pathname === "/api/lessons/10") {
          if (url.searchParams.get("view") === "1") viewedLessons.push(10);
          return Response.json({ lesson: { id: 10, slides: [], title: "Week 1 Lab" } });
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const { runtime, cleanup } = await createTestRuntime({ apiBaseUrl: `http://127.0.0.1:${fakeEd.port}/api/` });
    const app = await startAppServer(runtime);
    try {
      const user = upsertTestUser(runtime, { email: "ada@example.com", id: 101, name: "Ada" });
      await runtime.credentials.connect(user.id, "ed-token-lessons");
      const accessToken = issueAccessToken(runtime, {
        scopes: ["mcp:tools.read", "mcp:tools.write"],
        userId: user.id,
        username: user.email,
      });
      const callTool = async (name: string, args: Record<string, unknown>) => {
        const res = await fetch(`${app.baseUrl}/mcp`, {
          body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/call", params: { _meta: CLIENT_META, arguments: args, name } }),
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            "MCP-Protocol-Version": "2026-07-28",
            "Mcp-Method": "tools/call",
            "Mcp-Name": name,
          },
          method: "POST",
        });
        expect(res.status).toBe(200);
        return res.json();
      };

      // Populate cached lessons with lesson id=10
      await callTool("list_lessons", { courseId: 100 });
      // Live Ed replaces lesson id=10 with id=20
      lessonsVersion = 2;
      // mark_lessons_read MUST fetch live lessons and mark id=20 (NOT stale id=10)
      await callTool("mark_lessons_read", { courseId: 100, queries: ["Week 1 Lab"] });
      expect(viewedLessons).toEqual([20]);
    } finally {
      await app.close();
      await cleanup();
      fakeEd.stop(true);
    }
  });
});
