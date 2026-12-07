import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { EdCacheKind, EdReadCache } from "./ed/client.js";

interface CacheEnvelope<T> {
  expiresAt: number;
  gen: string;
  value: T;
}

const ALL_CACHE_KINDS: readonly EdCacheKind[] = [
  "attempts",
  "lesson",
  "lessons",
  "marking",
  "thread",
  "threads",
  "user",
];

export function defaultReadCacheRoot(): string {
  const base = process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");
  return join(base, "edstem-cli", "cache");
}

function sha256Prefix(input: string, len = 24): string {
  return createHash("sha256").update(input).digest("hex").slice(0, len);
}

/**
 * Zero-DB flat-file JSON read cache for local CLI invocations.
 * Scoped per sha256(apiBaseUrl + token) subdirectory with 0o600 files so
 * credentials never touch disk and different regions/tokens never collide.
 */
export function createFlatFileReadCache(
  apiBaseUrl: string,
  token: string,
  options: {
    bypassReadKinds?: readonly EdCacheKind[];
    cacheRoot?: string;
    readOnlyBypass?: boolean;
    /** Disable cache fills while keeping invalidate() active (for EDSTEM_NO_CACHE=1). */
    writeDisabled?: boolean;
  } = {}
): EdReadCache {
  const root = options.cacheRoot ?? defaultReadCacheRoot();
  const scopeDir = join(root, sha256Prefix(`${apiBaseUrl}\0${token}`, 24));
  const readOnlyBypass = Boolean(options.readOnlyBypass);
  const writeDisabled = Boolean(options.writeDisabled);
  const bypassKinds = options.bypassReadKinds?.length ? new Set(options.bypassReadKinds) : undefined;
  let dirReady: Promise<void> | undefined;

  const ensureDir = (): Promise<void> => {
    dirReady ??= mkdir(scopeDir, { mode: 0o700, recursive: true })
      .then(() => undefined)
      .catch(() => { dirReady = undefined; });
    return dirReady;
  };

  const filePathFor = (kind: EdCacheKind, key: string): string =>
    join(scopeDir, `${kind}-${sha256Prefix(key, 24)}.json`);

  const genFileFor = (kind: EdCacheKind): string => join(scopeDir, `_gen-${kind}`);

  const readGenMarker = async (kind: EdCacheKind): Promise<string> => {
    try {
      return await readFile(genFileFor(kind), "utf8");
    } catch {
      return "";
    }
  };

  const writeGenMarker = async (kind: EdCacheKind, marker: string): Promise<void> => {
    const target = genFileFor(kind);
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await ensureDir();
      await writeFile(temporary, marker, { flag: "wx", mode: 0o600 });
      await rename(temporary, target);
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  };

  return {
    captureGeneration(kind: EdCacheKind): Promise<string> {
      return readGenMarker(kind);
    },

    async get<T>(kind: EdCacheKind, key: string): Promise<T | undefined> {
      if (readOnlyBypass || bypassKinds?.has(kind)) return undefined;
      const currentGen = await readGenMarker(kind);
      let raw: string;
      try {
        raw = await readFile(filePathFor(kind, key), "utf8");
      } catch {
        return undefined;
      }
      try {
        const parsed = JSON.parse(raw) as Partial<CacheEnvelope<T>>;
        if (
          typeof parsed.expiresAt !== "number" ||
          parsed.expiresAt <= Date.now() ||
          (parsed.gen ?? "") !== currentGen
        ) {
          return undefined;
        }
        return parsed.value;
      } catch {
        return undefined;
      }
    },

    async set<T>(
      kind: EdCacheKind,
      key: string,
      value: T,
      ttlMs: number,
      expectedGeneration?: string
    ): Promise<void> {
      if (writeDisabled || ttlMs <= 0) return;
      const before = expectedGeneration !== undefined ? expectedGeneration : await readGenMarker(kind);
      if (expectedGeneration !== undefined && (await readGenMarker(kind)) !== before) {
        // Another process invalidated this cache kind while our fetch was in flight.
        return;
      }
      const target = filePathFor(kind, key);
      const temporary = `${target}.${randomUUID()}.tmp`;
      const payload: CacheEnvelope<T> = {
        expiresAt: Date.now() + ttlMs,
        gen: before,
        value,
      };
      try {
        await ensureDir();
        await writeFile(temporary, JSON.stringify(payload), { flag: "wx", mode: 0o600 });
        if ((await readGenMarker(kind)) !== before) {
          await rm(temporary, { force: true }).catch(() => undefined);
          return;
        }
        await rename(temporary, target);
        if ((await readGenMarker(kind)) !== before) {
          // Another process bumped the generation concurrently with rename(); purge the stale file.
          await rm(target, { force: true }).catch(() => undefined);
        }
      } catch {
        await rm(temporary, { force: true }).catch(() => undefined);
      }
    },

    async invalidate(kinds?: readonly EdCacheKind[]): Promise<void> {
      const targetKinds = kinds && kinds.length > 0 ? kinds : ALL_CACHE_KINDS;
      let entries: string[] = [];
      try {
        entries = await readdir(scopeDir);
      } catch {
        // Cold cache directory does not exist yet: still create scopeDir and write generation
        // markers so any concurrent cold reader sees the generation bump and discards stale fills.
      }
      const prefixes = targetKinds.map((kind) => `${kind}-`);
      const targets = entries.filter((name) => prefixes.some((prefix) => name.startsWith(prefix)));
      const marker = randomUUID();
      await Promise.all([
        ...targets.map((name) => rm(join(scopeDir, name), { force: true }).catch(() => undefined)),
        ...targetKinds.map((kind) => writeGenMarker(kind, marker)),
      ]);
    },
  };
}

/** Remove all cached flat-file entries for a given cache root (used on auth logout/login). */
export async function clearAllFlatFileCaches(cacheRoot = defaultReadCacheRoot()): Promise<void> {
  await rm(cacheRoot, { force: true, recursive: true }).catch(() => undefined);
}
