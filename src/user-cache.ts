import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { UserWithCourses } from "./ed/models.js";

const DISK_USER_CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedUserEnvelope {
  data: UserWithCourses;
  expiresAt: number;
  key: string;
}

export function defaultUserCacheFile(tokenFile: string): string {
  return join(dirname(tokenFile), "user-cache.json");
}

function cacheKey(apiBaseUrl: string, token: string): string {
  return createHash("sha256").update(`${apiBaseUrl}\0${token}`).digest("hex").slice(0, 32);
}

export async function readDiskUserCache(
  cachePath: string,
  apiBaseUrl: string,
  token: string
): Promise<UserWithCourses | undefined> {
  let raw: string;
  try {
    raw = await readFile(cachePath, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<CachedUserEnvelope>;
    if (
      parsed.key !== cacheKey(apiBaseUrl, token) ||
      typeof parsed.expiresAt !== "number" ||
      parsed.expiresAt <= Date.now() ||
      !parsed.data ||
      typeof parsed.data !== "object" ||
      !parsed.data.user ||
      !Array.isArray(parsed.data.courses)
    ) {
      return undefined;
    }
    return parsed.data;
  } catch {
    return undefined;
  }
}

export async function writeDiskUserCache(
  cachePath: string,
  apiBaseUrl: string,
  token: string,
  data: UserWithCourses
): Promise<void> {
  const payload: CachedUserEnvelope = {
    data,
    expiresAt: Date.now() + DISK_USER_CACHE_TTL_MS,
    key: cacheKey(apiBaseUrl, token),
  };
  const temporary = `${cachePath}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(cachePath), { mode: 0o700, recursive: true });
    await writeFile(temporary, JSON.stringify(payload), { flag: "wx", mode: 0o600 });
    await rename(temporary, cachePath);
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function clearDiskUserCache(cachePath: string): Promise<void> {
  await rm(cachePath, { force: true }).catch(() => undefined);
}
