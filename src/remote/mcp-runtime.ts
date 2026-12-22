import type { McpServer } from "@modelcontextprotocol/server";

import { createMemoryReadCache, EdApiError, EdClient, type EdCacheTtls } from "../ed/client.js";
import {
  createEdMcpServer,
  type EdMcpRuntime,
  type McpToolContext,
} from "../mcp/server.js";
import {
  EdNotConnectedError,
  EdReconnectRequiredError,
} from "./credentials/service.js";
import type { Runtime } from "./runtime.js";

const CLIENT_CACHE_TTL_MS = 120_000;
const USER_CACHE_TTL_MS = 30_000;
const CLIENT_CACHE_MAX_ENTRIES = 1_000;
const READ_CACHE_MAX_ENTRIES = 64;

const REMOTE_READ_CACHE_TTLS: EdCacheTtls = {
  attempts: 30_000,
  lesson: 30_000,
  lessons: 30_000,
  marking: 30_000,
  thread: 15_000,
  threads: 15_000,
  user: USER_CACHE_TTL_MS,
};

interface CachedRemoteClient {
  client: EdClient;
  expiresAt: number;
  revision: number;
}

interface RuntimeClientCache {
  adapter?: EdMcpRuntime;
  byUser: Map<number, CachedRemoteClient>;
  devClient?: EdClient;
  devReadCache?: ReturnType<typeof createMemoryReadCache>;
  readCachesByUser: Map<number, { cache: ReturnType<typeof createMemoryReadCache>; revision: number }>;
}

const runtimeCaches = new WeakMap<Runtime, RuntimeClientCache>();

function getRuntimeCache(runtime: Runtime): RuntimeClientCache {
  let cache = runtimeCaches.get(runtime);
  if (!cache) {
    cache = { byUser: new Map(), readCachesByUser: new Map() };
    runtimeCaches.set(runtime, cache);
  }
  return cache;
}

function getSharedUserReadCache(
  cache: RuntimeClientCache,
  userId: number,
  revision: number
): ReturnType<typeof createMemoryReadCache> {
  const existing = cache.readCachesByUser.get(userId);
  if (existing && existing.revision === revision) {
    return existing.cache;
  }
  const created = createMemoryReadCache(READ_CACHE_MAX_ENTRIES);
  if (cache.readCachesByUser.size >= CLIENT_CACHE_MAX_ENTRIES) {
    const oldest = cache.readCachesByUser.keys().next();
    if (!oldest.done) cache.readCachesByUser.delete(oldest.value);
  }
  cache.readCachesByUser.set(userId, { cache: created, revision });
  return created;
}

function buildRemoteAdapter(runtime: Runtime, cache: RuntimeClientCache): EdMcpRuntime {
  return {
    profile: runtime.config.mcpProfile,
    defaultMaxTokens: runtime.config.defaultMaxTokens,
    authErrorExtra: () => ({
      reconnect_url: new URL("/reconnect", runtime.config.publicBaseUrl).toString(),
    }),
    canWrite: (context) => {
      const authInfo = context.http?.authInfo;
      if (!authInfo) {
        return Boolean(runtime.config.devEdApiToken);
      }
      return authInfo.scopes.includes(runtime.config.oauth.writeScope);
    },
    getClient: (context) => {
      const userId = getUserId(context);
      if (userId !== undefined) {
        const revision = runtime.credentials.getRevision(userId);
        const now = Date.now();
        const cached = cache.byUser.get(userId);
        if (cached && cached.revision === revision && cached.expiresAt > now) {
          return cached.client;
        }
        cache.byUser.delete(userId);
        const token = runtime.credentials.getDecryptedEdToken(userId);
        const client = new EdClient({
          apiBaseUrl: runtime.config.apiBaseUrl,
          readCache: getSharedUserReadCache(cache, userId, revision),
          readCacheTtls: REMOTE_READ_CACHE_TTLS,
          token,
          userCacheTtlMs: USER_CACHE_TTL_MS,
        });
        if (cache.byUser.size >= CLIENT_CACHE_MAX_ENTRIES) {
          const oldest = cache.byUser.keys().next();
          if (!oldest.done) cache.byUser.delete(oldest.value);
        }
        cache.byUser.set(userId, {
          client,
          expiresAt: now + CLIENT_CACHE_TTL_MS,
          revision,
        });
        return client;
      }
      if (runtime.config.devEdApiToken) {
        cache.devReadCache ??= createMemoryReadCache(READ_CACHE_MAX_ENTRIES);
        cache.devClient ??= new EdClient({
          apiBaseUrl: runtime.config.apiBaseUrl,
          readCache: cache.devReadCache,
          readCacheTtls: REMOTE_READ_CACHE_TTLS,
          token: runtime.config.devEdApiToken,
          userCacheTtlMs: USER_CACHE_TTL_MS,
        });
        return cache.devClient;
      }
      throw new EdNotConnectedError();
    },
    mapError: (error, context) => {
      if (error instanceof EdApiError && (error.statusCode === 401 || error.statusCode === 403)) {
        const userId = getUserId(context);
        if (userId !== undefined) {
          cache.byUser.delete(userId);
          cache.readCachesByUser.delete(userId);
        } else {
          cache.devClient = undefined;
          cache.devReadCache = undefined;
        }
        return undefined;
      }
      if (error instanceof EdNotConnectedError) {
        return { message: error.message, type: "EDSTEM_NOT_CONNECTED" };
      }
      if (error instanceof EdReconnectRequiredError) {
        return {
          extra: { reconnect_url: new URL("/reconnect", runtime.config.publicBaseUrl).toString() },
          message: error.message,
          type: "EDSTEM_REAUTH_REQUIRED",
        };
      }
      return undefined;
    },
    onAuthExpired: (context) => {
      const userId = getUserId(context);
      if (userId !== undefined) {
        cache.byUser.delete(userId);
        cache.readCachesByUser.delete(userId);
        runtime.credentials.markInvalid(userId);
      } else {
        cache.devClient = undefined;
        cache.devReadCache = undefined;
      }
    },
    onMutation: async (context, client) => {
      await client.invalidateCache();
      const userId = getUserId(context);
      if (userId !== undefined) {
        const current = cache.byUser.get(userId)?.client;
        if (current && current !== client) {
          await current.invalidateCache();
        }
        await cache.readCachesByUser.get(userId)?.cache.invalidate();
      } else {
        if (cache.devClient && cache.devClient !== client) {
          await cache.devClient.invalidateCache();
        }
        await cache.devReadCache?.invalidate();
      }
    },
  };
}

/**
 * Create a fresh, isolated McpServer per request backed by the runtime's shared
 * per-user EdClient and short-TTL read cache.
 */
export function createRemoteMcpServer(runtime: Runtime): McpServer {
  const cache = getRuntimeCache(runtime);
  cache.adapter ??= buildRemoteAdapter(runtime, cache);
  return createEdMcpServer(cache.adapter);
}

function getUserId(context: McpToolContext): number | undefined {
  const userId = context.http?.authInfo?.extra?.userId;
  return typeof userId === "number" ? userId : undefined;
}
