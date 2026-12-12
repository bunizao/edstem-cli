import { validateOriginHeader, type AuthInfo } from "@modelcontextprotocol/server";
import {
  createMcpHandler,
  type StatelessMcpHandler
} from "agents/mcp/server";

import { createMemoryReadCache, EdApiError, EdClient, type EdCacheTtls } from "./ed/client.js";
import type { UserWithCourses } from "./ed/models.js";
import { createEdMcpServer, type McpToolContext } from "./mcp/server.js";
import {
  EdApiBaseUrlError,
  EdApiUpstreamError,
  EdTokenInvalidError,
  verifyEdToken
} from "./remote/credentials/verifier.js";

const DEFAULT_ED_API_BASE_URL = "https://edstem.org/api/";
const READ_SCOPE = "mcp:tools.read";
const WRITE_SCOPE = "mcp:tools.write";
const TOKEN_CACHE_TTL_MS = 5 * 60 * 1000;
const TOKEN_CACHE_MAX_ENTRIES = 1000;
const CLIENT_USER_CACHE_TTL_MS = 30_000;
const CLIENT_CACHE_MAX_ENTRIES = 500;
const READ_CACHE_MAX_ENTRIES = 64;
const HANDLER_CACHE_MAX_ENTRIES = 32;
const WORKER_READ_CACHE_TTLS: EdCacheTtls = {
  attempts: 30_000,
  lesson: 30_000,
  lessons: 30_000,
  marking: 30_000,
  thread: 15_000,
  threads: 15_000,
  user: CLIENT_USER_CACHE_TTL_MS,
};

// Keyed by normalized config string so per-request fresh `env` objects in workerd still reuse handlers.
const handlers = new Map<string, StatelessMcpHandler>();

// Verified tokens, keyed by `${apiBaseUrl}\0${sha256(token)}` so raw tokens never live in the map
// and distinct Ed regions / base URLs never collide.
const verifiedTokens = new Map<string, CachedIdentity>();
// Bounded per-isolate EdClient cache and shared per-token read cache keyed by `${apiBaseUrl}\0${sha256(token)}`.
const cachedClients = new Map<string, { client: EdClient; expiresAt: number }>();
const sharedReadCaches = new Map<string, ReturnType<typeof createMemoryReadCache>>();

export interface WorkerEnv {
  EDSTEM_MCP_PROFILE?: string;
  EDSTEM_MCP_MAX_TOKENS?: string;
  ED_API_BASE_URL?: string;
  MCP_ALLOWED_HOSTNAMES?: string;
  MCP_ALLOWED_ORIGIN_HOSTNAMES?: string;
  MCP_TOKEN_CACHE_TTL_SECONDS?: string;
  MCP_ALLOW_POSTING?: string;
}

type Credential = {
  source: "api-key" | "bearer";
  token: string;
};

type CachedIdentity = {
  edUserId: number;
  expiresAt: number;
};

const worker = {
  async fetch(
    request: Request,
    env: WorkerEnv,
    context: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/healthz" && request.method === "GET") {
      return jsonResponse({ ok: true, service: "edstem-mcp-worker" });
    }

    const handler = getHandler(env);
    if (request.method === "OPTIONS") {
      return handler(request, env, context);
    }

    if (url.pathname !== "/mcp") {
      return handler(request, env, context);
    }

    const credential = readCredential(request);
    if (credential instanceof Response) {
      return withWorkerCors(request, env, credential);
    }

    const authInfo = await verifyCredential(credential, env);
    if (authInfo instanceof Response) {
      return withWorkerCors(request, env, authInfo);
    }

    return handler.fetch(request, { authInfo });
  }
} satisfies ExportedHandler<WorkerEnv>;

export default worker;

function handlerConfigKey(env: WorkerEnv, apiBaseUrl: string, ttlMs: number): string {
  return JSON.stringify([
    apiBaseUrl,
    ttlMs,
    env.EDSTEM_MCP_PROFILE,
    env.EDSTEM_MCP_MAX_TOKENS,
    env.MCP_ALLOW_POSTING === "1",
    env.MCP_ALLOWED_HOSTNAMES?.trim() ?? "",
    env.MCP_ALLOWED_ORIGIN_HOSTNAMES?.trim() ?? "",
  ]);
}

function getHandler(env: WorkerEnv): StatelessMcpHandler {
  const apiBaseUrl = normalizeApiBaseUrl(env.ED_API_BASE_URL);
  const ttlMs = tokenCacheTtlMs(env);
  const key = handlerConfigKey(env, apiBaseUrl, ttlMs);
  const existing = handlers.get(key);
  if (existing) {
    return existing;
  }

  const allowPosting = env.MCP_ALLOW_POSTING === "1";

  const evictCredential = (tokenHash: string | undefined): void => {
    if (!tokenHash) return;
    const cacheKey = `${apiBaseUrl}\0${tokenHash}`;
    verifiedTokens.delete(cacheKey);
    cachedClients.delete(cacheKey);
    sharedReadCaches.delete(cacheKey);
  };

  const getSharedReadCache = (clientKey: string) => {
    const existing = sharedReadCaches.get(clientKey);
    if (existing) return existing;
    const created = createMemoryReadCache(READ_CACHE_MAX_ENTRIES);
    if (sharedReadCaches.size >= CLIENT_CACHE_MAX_ENTRIES) {
      const oldest = sharedReadCaches.keys().next();
      if (!oldest.done) sharedReadCaches.delete(oldest.value);
    }
    sharedReadCaches.set(clientKey, created);
    return created;
  };

  const handler = createMcpHandler(
    ({ authInfo }) => {
      if (!authInfo?.token) {
        throw new Error("Verified MCP auth context is missing a token.");
      }
      const token = authInfo.token;
      const tokenHash = typeof authInfo.extra?.tokenHash === "string"
        ? authInfo.extra.tokenHash
        : undefined;
      const initialUser = authInfo.extra?.initialUser as UserWithCourses | undefined;

      // Fresh McpServer per request prevents cross-request transport/abort/state leaks,
      // while reusing the per-user EdClient and module-cached tools/list JSON schemas.
      return createEdMcpServer({
        profile: env.EDSTEM_MCP_PROFILE,
        defaultMaxTokens: env.EDSTEM_MCP_MAX_TOKENS,
        canPost: () => allowPosting,
        canWrite: () => true,
        getClient: () => {
          if (ttlMs > 0 && tokenHash) {
            const clientKey = `${apiBaseUrl}\0${tokenHash}`;
            const now = Date.now();
            const existingClient = cachedClients.get(clientKey);
            if (existingClient && existingClient.expiresAt > now) {
              return existingClient.client;
            }
            cachedClients.delete(clientKey);
            const userTtl = Math.min(CLIENT_USER_CACHE_TTL_MS, ttlMs);
            const client = new EdClient({
              apiBaseUrl,
              initialUser,
              readCache: getSharedReadCache(clientKey),
              readCacheTtls: {
                attempts: Math.min(WORKER_READ_CACHE_TTLS.attempts!, ttlMs),
                lesson: Math.min(WORKER_READ_CACHE_TTLS.lesson!, ttlMs),
                lessons: Math.min(WORKER_READ_CACHE_TTLS.lessons!, ttlMs),
                marking: Math.min(WORKER_READ_CACHE_TTLS.marking!, ttlMs),
                thread: Math.min(WORKER_READ_CACHE_TTLS.thread!, ttlMs),
                threads: Math.min(WORKER_READ_CACHE_TTLS.threads!, ttlMs),
                user: userTtl,
              },
              token,
              userCacheTtlMs: userTtl,
            });
            if (cachedClients.size >= CLIENT_CACHE_MAX_ENTRIES) {
              const oldest = cachedClients.keys().next();
              if (!oldest.done) cachedClients.delete(oldest.value);
            }
            cachedClients.set(clientKey, { client, expiresAt: now + ttlMs });
            return client;
          }

          return new EdClient({ apiBaseUrl, initialUser, token });
        },
        mapError: (error) => {
          if (error instanceof EdApiError && (error.statusCode === 401 || error.statusCode === 403)) {
            evictCredential(tokenHash);
          }
          return undefined;
        },
        onAuthExpired: async (_context: McpToolContext) => {
          const resolvedHash = tokenHash ?? await hashToken(token);
          evictCredential(resolvedHash);
        },
        onMutation: async (_context, client) => {
          await client.invalidateCache();
          if (tokenHash) {
            const clientKey = `${apiBaseUrl}\0${tokenHash}`;
            const current = cachedClients.get(clientKey)?.client;
            if (current && current !== client) {
              await current.invalidateCache();
            }
            await sharedReadCaches.get(clientKey)?.invalidate();
          }
        }
      });
    },
    {
      allowedHostnames: parseHostnameList(env.MCP_ALLOWED_HOSTNAMES),
      allowedOriginHostnames: parseAllowedOriginHostnames(env.MCP_ALLOWED_ORIGIN_HOSTNAMES),
      corsOptions: {
        headers:
          "Content-Type, Accept, Authorization, X-API-Key, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
        exposeHeaders: "mcp-session-id, MCP-Protocol-Version, WWW-Authenticate"
      },
      legacy: "stateless",
      route: "/mcp"
    }
  );
  if (handlers.size >= HANDLER_CACHE_MAX_ENTRIES) {
    const oldest = handlers.keys().next();
    if (!oldest.done) handlers.delete(oldest.value);
  }
  handlers.set(key, handler);
  return handler;
}

function readCredential(request: Request): Credential | Response {
  const authorization = request.headers.get("authorization")?.trim();
  const apiKey = request.headers.get("x-api-key")?.trim();
  let bearerToken: string | undefined;

  if (authorization) {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization);
    if (!match?.[1]) {
      return unauthorizedResponse(
        "invalid_request",
        "Authorization must use the Bearer scheme."
      );
    }
    bearerToken = match[1];
  }

  if (bearerToken && apiKey && bearerToken !== apiKey) {
    return unauthorizedResponse(
      "invalid_request",
      "Authorization and X-API-Key credentials must match."
    );
  }
  if (bearerToken) {
    return { source: "bearer", token: bearerToken };
  }
  if (apiKey) {
    return { source: "api-key", token: apiKey };
  }
  return unauthorizedResponse(
    "unauthorized",
    "Bearer token or X-API-Key is required."
  );
}

async function verifyCredential(
  credential: Credential,
  env: WorkerEnv
): Promise<AuthInfo | Response> {
  const apiBaseUrl = normalizeApiBaseUrl(env.ED_API_BASE_URL);
  const ttlMs = tokenCacheTtlMs(env);
  const tokenHash = ttlMs > 0 ? await hashToken(credential.token) : undefined;
  const cacheKey = tokenHash ? `${apiBaseUrl}\0${tokenHash}` : undefined;
  if (cacheKey) {
    const cached = readCachedIdentity(cacheKey);
    if (cached) {
      return buildAuthInfo(credential, cached.edUserId, tokenHash);
    }
  }

  try {
    const identity = await verifyEdToken(credential.token, apiBaseUrl);
    if (cacheKey) {
      cacheIdentity(cacheKey, identity.edUserId, ttlMs);
    }
    // Reuse UserWithCourses from verifyEdToken for this request to eliminate double GET /api/user.
    return buildAuthInfo(credential, identity.edUserId, tokenHash, identity.userWithCourses);
  } catch (error) {
    if (error instanceof EdTokenInvalidError) {
      return unauthorizedResponse(
        "invalid_token",
        "The Ed access token or API key is invalid."
      );
    }
    if (error instanceof EdApiBaseUrlError || error instanceof EdApiUpstreamError) {
      console.error("Ed credential verification failed", error);
      return jsonResponse(
        {
          error: "temporarily_unavailable",
          error_description: "The Ed API could not verify this credential."
        },
        503
      );
    }
    throw error;
  }
}

function buildAuthInfo(
  credential: Credential,
  edUserId: number,
  tokenHash?: string,
  initialUser?: UserWithCourses
): AuthInfo {
  return {
    clientId: `ed:${edUserId}`,
    extra: {
      authMethod: credential.source,
      edUserId,
      ...(tokenHash ? { tokenHash } : {}),
      ...(initialUser ? { initialUser } : {}),
    },
    scopes: [READ_SCOPE, WRITE_SCOPE],
    token: credential.token
  };
}

function readCachedIdentity(cacheKey: string): CachedIdentity | undefined {
  const cached = verifiedTokens.get(cacheKey);
  if (!cached) {
    return undefined;
  }
  if (cached.expiresAt <= Date.now()) {
    verifiedTokens.delete(cacheKey);
    return undefined;
  }
  return cached;
}

function cacheIdentity(cacheKey: string, edUserId: number, ttlMs: number): void {
  verifiedTokens.delete(cacheKey);
  if (verifiedTokens.size >= TOKEN_CACHE_MAX_ENTRIES) {
    const oldest = verifiedTokens.keys().next();
    if (!oldest.done) {
      verifiedTokens.delete(oldest.value);
    }
  }
  verifiedTokens.set(cacheKey, { edUserId, expiresAt: Date.now() + ttlMs });
}

function tokenCacheTtlMs(env: WorkerEnv): number {
  const raw = env.MCP_TOKEN_CACHE_TTL_SECONDS?.trim();
  if (!raw) {
    return TOKEN_CACHE_TTL_MS;
  }
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return TOKEN_CACHE_TTL_MS;
  }
  return seconds * 1000;
}

async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeApiBaseUrl(value: string | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    return DEFAULT_ED_API_BASE_URL;
  }
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}

function parseHostnameList(value: string | undefined): string[] | undefined {
  const hostnames = value
    ?.split(",")
    .map((hostname) => hostname.trim())
    .filter((hostname) => hostname.length > 0);
  return hostnames && hostnames.length > 0 ? hostnames : undefined;
}

function parseAllowedOriginHostnames(value: string | undefined): string[] | "*" | undefined {
  const hostnames = parseHostnameList(value);
  if (!hostnames) return undefined;
  return hostnames.length === 1 && hostnames[0] === "*" ? "*" : hostnames;
}

function unauthorizedResponse(error: string, description: string): Response {
  return jsonResponse(
    {
      error,
      error_description: description
    },
    401,
    {
      "WWW-Authenticate": `Bearer error="${escapeHeaderValue(error)}", error_description="${escapeHeaderValue(description)}"`
    }
  );
}

function jsonResponse(
  payload: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(payload), {
    headers: {
      "Content-Type": "application/json",
      ...headers
    },
    status
  });
}

const WORKER_CORS_ALLOW_HEADERS =
  "Content-Type, Accept, Authorization, X-API-Key, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name";
const WORKER_CORS_EXPOSE_HEADERS = "mcp-session-id, MCP-Protocol-Version, WWW-Authenticate";

function withWorkerCors(request: Request, env: WorkerEnv, response: Response): Response {
  const allowedOrigins = parseAllowedOriginHostnames(env.MCP_ALLOWED_ORIGIN_HOSTNAMES);
  const requestOrigin = request.headers.get("origin")?.trim();
  let allowOrigin: string | undefined;

  if (allowedOrigins === undefined || allowedOrigins === "*") {
    allowOrigin = "*";
  } else if (requestOrigin && validateOriginHeader(requestOrigin, allowedOrigins).ok) {
    // Reuse @modelcontextprotocol/server's exact Origin validator so extension wildcards
    // (e.g. moz-extension://*, chrome-extension://*) and IPv6/host allowlists match preflight.
    allowOrigin = requestOrigin;
  }

  const headers = new Headers(response.headers);
  if (allowOrigin) {
    headers.set("Access-Control-Allow-Origin", allowOrigin);
    headers.set("Access-Control-Allow-Headers", WORKER_CORS_ALLOW_HEADERS);
    headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    headers.set("Access-Control-Expose-Headers", WORKER_CORS_EXPOSE_HEADERS);
    if (allowOrigin !== "*") {
      const vary = headers.get("Vary");
      if (!vary) headers.set("Vary", "Origin");
      else if (!/\bOrigin\b/i.test(vary)) headers.set("Vary", `${vary}, Origin`);
    }
  }
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function escapeHeaderValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}
