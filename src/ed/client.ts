import { ED_REGIONS } from "./regions.js";
import type { RawThreadFilter } from "./filter.js";
import type {
  Comment,
  Course,
  Lesson,
  LessonAttempt,
  LessonAttempts,
  LessonMarkingStatus,
  LessonModule,
  LessonQuestion,
  LessonQuestionResponse,
  LessonSlide,
  Thread,
  ThreadMetrics,
  User,
  UserWithCourses
} from "./models.js";

export type EdCacheKind =
  | "user"
  | "lessons"
  | "lesson"
  | "threads"
  | "thread"
  | "attempts"
  | "marking";

export interface ReadInfo {
  source: "cache" | "live";
  fetchedAt?: string;
  ageSeconds?: number;
}
export interface ReadOptions {
  fresh?: boolean;
  onRead?: (info: ReadInfo) => void;
}

// Shared memory caches preserve object identity across clients. Persistent cache
// adapters can return a copy, in which case the original time is unknown.
const fetchedTimes = new WeakMap<object, number>();
function reportRead(options: ReadOptions, value: object, source: ReadInfo["source"]) {
  const now = Date.now();
  if (source === "live") fetchedTimes.set(value, now);
  const time = fetchedTimes.get(value);
  options.onRead?.({ source, ...(time !== undefined && {
    fetchedAt: new Date(time).toISOString(), ageSeconds: Math.max(0, Math.floor((now - time) / 1000)),
  }) });
}

export interface EdReadCache {
  /** Capture an opaque generation token for `kind` before starting a live fetch. */
  captureGeneration?(kind: EdCacheKind): string | Promise<string>;
  get<T>(kind: EdCacheKind, key: string): T | undefined | Promise<T | undefined>;
  invalidate(kinds?: readonly EdCacheKind[]): void | Promise<void>;
  set<T>(
    kind: EdCacheKind,
    key: string,
    value: T,
    ttlMs: number,
    expectedGeneration?: string
  ): void | Promise<void>;
}

export type EdCacheTtls = Partial<Record<EdCacheKind, number>>;

const DEFAULT_READ_CACHE_TTLS: Readonly<Record<EdCacheKind, number>> = {
  attempts: 60_000,
  lesson: 60_000,
  lessons: 30_000,
  marking: 60_000,
  thread: 30_000,
  threads: 30_000,
  user: 60_000,
};

/**
 * Runtime-neutral bounded in-memory LRU cache for EdClient read responses.
 * Used by Remote MCP and Cloudflare Worker per-user cached clients.
 */
export function createMemoryReadCache(maxEntries = 64): EdReadCache {
  const entries = new Map<string, { expiresAt: number; kind: EdCacheKind; value: unknown }>();
  const generations: Record<EdCacheKind, number> = {
    attempts: 0,
    lesson: 0,
    lessons: 0,
    marking: 0,
    thread: 0,
    threads: 0,
    user: 0,
  };

  return {
    captureGeneration(kind: EdCacheKind): string {
      return String(generations[kind]);
    },

    get<T>(kind: EdCacheKind, key: string): T | undefined {
      const composite = `${kind}\0${key}`;
      const entry = entries.get(composite);
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        entries.delete(composite);
        return undefined;
      }
      // Promote to MRU.
      entries.delete(composite);
      entries.set(composite, entry);
      return entry.value as T;
    },

    set<T>(
      kind: EdCacheKind,
      key: string,
      value: T,
      ttlMs: number,
      expectedGeneration?: string
    ): void {
      if (ttlMs <= 0) return;
      if (expectedGeneration !== undefined && expectedGeneration !== String(generations[kind])) {
        return;
      }
      const composite = `${kind}\0${key}`;
      entries.delete(composite);
      if (entries.size >= maxEntries) {
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
      }
      entries.set(composite, { expiresAt: Date.now() + ttlMs, kind, value });
    },

    invalidate(kinds?: readonly EdCacheKind[]): void {
      if (!kinds || kinds.length === 0) {
        generations.attempts += 1;
        generations.lesson += 1;
        generations.lessons += 1;
        generations.marking += 1;
        generations.thread += 1;
        generations.threads += 1;
        generations.user += 1;
        entries.clear();
        return;
      }
      for (const kind of kinds) {
        generations[kind] += 1;
      }
      const targetKinds = new Set(kinds);
      for (const [key, entry] of entries) {
        if (targetKinds.has(entry.kind)) {
          entries.delete(key);
        }
      }
    },
  };
}

export class EdApiError extends Error {
  /** Ed's own error code, such as results_unreleased; empty when Ed sent none. */
  readonly code: string;
  readonly kind: "api" | "auth_expired" | "base_url" | "network" | "upstream";
  readonly statusCode: number;

  constructor(
    kind: "api" | "auth_expired" | "base_url" | "network" | "upstream",
    statusCode: number,
    message: string,
    code = ""
  ) {
    super(message);
    this.code = code;
    this.kind = kind;
    this.name = "EdApiError";
    this.statusCode = statusCode;
  }
}

export class EdAuthExpiredError extends EdApiError {
  constructor(statusCode: number, message: string) {
    super("auth_expired", statusCode, message);
    this.name = "EdAuthExpiredError";
  }
}

export interface SlideAnswerResult {
  correct: boolean | null;
  explanation: unknown;
  slideCompleted: boolean;
  solution: unknown;
}

export interface SlideSubmitResult {
  submitted: boolean;
}

export type ThreadAction = "star" | "unstar" | "watch" | "unwatch" |
  "upvote" | "unvote" | "mark-read" | "mark-unread";

export interface ThreadCreateInput {
  anonymous?: boolean;
  category?: string;
  /** Ed document XML, as produced by markdownToEdDocument. */
  content: string;
  private?: boolean;
  title: string;
  type: string;
}

export interface CommentCreateInput {
  anonymous?: boolean;
  /** Ed document XML, as produced by markdownToEdDocument. */
  content: string;
  private?: boolean;
  type: "answer" | "comment";
}

export interface EdClientOptions {
  apiBaseUrl?: string;
  fetch?: FetchLike;
  /** Pre-populated user/course metadata (e.g. from token verification or CLI cache). */
  initialUser?: UserWithCourses;
  /** Optional short TTL for in-memory fetchLessons() memoization (default 0 = disabled). */
  lessonsCacheTtlMs?: number;
  maxRetries?: number;
  /** Invoked when a live /api/user fetch succeeds, so callers can persist metadata. */
  onUserFetched?: (user: UserWithCourses) => void | Promise<void>;
  /** Optional pluggable read cache (in-memory LRU or CLI flat-file JSON cache). */
  readCache?: EdReadCache;
  /** Per-resource TTL overrides (ms) when `readCache` is enabled. */
  readCacheTtls?: EdCacheTtls;
  retryBaseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  token: string;
  timeoutMs?: number;
  /** Called once per request. The URL never carries the token, which is a header. */
  trace?: (entry: { method: string; url: string; status: number; ms: number }) => void;
  /** TTL for in-memory fetchUser() memoization (default 60s). */
  userCacheTtlMs?: number;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface RawThreadsPagePayload {
  rawThreads: unknown[];
  rawUsers: unknown[];
}

export interface FilteredThreadsPage {
  fromCache: boolean;
  matches: Thread[];
  passedSinceCutoff: boolean;
  rawCount: number;
}

export interface ThreadsPageWithMeta {
  fromCache: boolean;
  threads: Thread[];
}

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const USER_CACHE_TTL_MS = 60_000;
const LESSONS_CACHE_MAX_ENTRIES = 50;
const EMPTY_RECORD: Record<string, unknown> = Object.freeze({});
const EMPTY_USERS_MAP: Map<number, User> = new Map();
const EMPTY_MODULE_NAMES: Map<number, string> = new Map();

export class EdClient {
  private cachedUser?: { expiresAt: number; value: Promise<UserWithCourses> };
  private readonly cachedLessons = new Map<
    number,
    { expiresAt: number; value: Promise<{ lessons: Lesson[]; modules: LessonModule[] }> }
  >();
  private readonly cacheGenerations: Record<EdCacheKind, number> = {
    attempts: 0,
    lesson: 0,
    lessons: 0,
    marking: 0,
    thread: 0,
    threads: 0,
    user: 0,
  };
  private readonly pendingCacheWrites = new Map<EdCacheKind, Set<Promise<void>>>();
  private readonly apiBaseUrl: string;
  private readonly fetch: FetchLike;
  private readonly lessonsCacheTtlMs: number;
  private readonly maxRetries: number;
  private readonly onUserFetched?: (user: UserWithCourses) => void | Promise<void>;
  private readonly readCache?: EdReadCache;
  private readonly readCacheTtls: Record<EdCacheKind, number>;
  private readonly retryBaseDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly trace: EdClientOptions["trace"];
  private readonly userCacheTtlMs: number;

  constructor(options: EdClientOptions) {
    this.apiBaseUrl = ensureTrailingSlash(
      options.apiBaseUrl ?? readEnvironmentValue("EDSTEM_BASE_URL") ?? "https://edstem.org/api/"
    );
    this.fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.lessonsCacheTtlMs = options.lessonsCacheTtlMs ?? 0;
    this.maxRetries = options.maxRetries ?? 3;
    this.onUserFetched = options.onUserFetched;
    this.readCache = options.readCache;
    this.readCacheTtls = { ...DEFAULT_READ_CACHE_TTLS, ...options.readCacheTtls };
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 1_000;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.trace = options.trace;
    this.userCacheTtlMs = options.userCacheTtlMs ?? USER_CACHE_TTL_MS;
    if (options.initialUser && this.userCacheTtlMs > 0) {
      this.cachedUser = {
        expiresAt: Date.now() + this.userCacheTtlMs,
        value: Promise.resolve(options.initialUser)
      };
    }
  }

  private bumpCacheGeneration(kinds?: readonly EdCacheKind[]): void {
    if (!kinds || kinds.length === 0) {
      this.cacheGenerations.attempts += 1;
      this.cacheGenerations.lesson += 1;
      this.cacheGenerations.lessons += 1;
      this.cacheGenerations.marking += 1;
      this.cacheGenerations.thread += 1;
      this.cacheGenerations.threads += 1;
      this.cacheGenerations.user += 1;
      return;
    }
    for (const kind of kinds) {
      this.cacheGenerations[kind] += 1;
    }
  }

  private async captureExternalGeneration(kind: EdCacheKind): Promise<string | undefined> {
    if (!this.readCache?.captureGeneration) return undefined;
    return await this.readCache.captureGeneration(kind);
  }

  private async setReadCache<T>(
    kind: EdCacheKind,
    key: string,
    value: T,
    ttlMs: number,
    gen: number,
    extGen?: string
  ): Promise<void> {
    if (!this.readCache || this.cacheGenerations[kind] !== gen) {
      return;
    }
    let bucket = this.pendingCacheWrites.get(kind);
    if (!bucket) {
      bucket = new Set();
      this.pendingCacheWrites.set(kind, bucket);
    }
    const writePromise = Promise.resolve(this.readCache.set(kind, key, value, ttlMs, extGen));
    bucket.add(writePromise);
    try {
      await writePromise;
    } finally {
      bucket.delete(writePromise);
    }
    // If an invalidation occurred while the async cache.set() was awaiting, immediately
    // purge the stale entry that just landed.
    if (this.cacheGenerations[kind] !== gen) {
      await this.readCache.invalidate([kind]);
    }
  }

  /** Clear all in-memory and pluggable cached metadata. */
  async invalidateCache(kinds?: readonly EdCacheKind[]): Promise<void> {
    this.bumpCacheGeneration(kinds);
    if (!kinds || kinds.includes("user")) {
      this.cachedUser = undefined;
    }
    if (!kinds || kinds.includes("lessons")) {
      this.cachedLessons.clear();
    }
    const targetKinds: readonly EdCacheKind[] = kinds && kinds.length > 0
      ? kinds
      : ["attempts", "lesson", "lessons", "marking", "thread", "threads", "user"];
    const inFlight: Promise<void>[] = [];
    for (const kind of targetKinds) {
      const bucket = this.pendingCacheWrites.get(kind);
      if (bucket && bucket.size > 0) {
        for (const p of bucket) inFlight.push(p);
      }
    }
    await this.readCache?.invalidate(kinds);
    if (inFlight.length > 0) {
      await Promise.allSettled(inFlight);
      await this.readCache?.invalidate(kinds);
    }
  }

  async fetchCourseThread(
    courseId: number,
    number: number,
    options: ReadOptions = {}
  ): Promise<Thread> {
    const cacheKey = `course:${courseId}:${number}`;
    if (!options.fresh && this.readCache) {
      const cached = await this.readCache.get<Thread>("thread", cacheKey);
      if (cached) {
        reportRead(options, cached, "cache");
        return cached;
      }
    }
    const gen = this.cacheGenerations.thread;
    const extGen = await this.captureExternalGeneration("thread");
    const data = await this.get(`courses/${courseId}/threads/${number}`);
    const users = buildUsersMap(asArray(data.users));
    const thread = parseThread(asRecord(data.thread ?? data), users);
    await this.setReadCache("thread", cacheKey, thread, this.readCacheTtls.thread, gen, extGen);
    reportRead(options, thread, "live");
    return thread;
  }

  async fetchLesson(lessonId: number, options: ReadOptions & { view?: boolean } = {}): Promise<Lesson> {
    const cacheKey = String(lessonId);
    if (!options.view && !options.fresh && this.readCache) {
      const cached = await this.readCache.get<Lesson>("lesson", cacheKey);
      if (cached) {
        reportRead(options, cached, "cache");
        return cached;
      }
    }
    const gen = this.cacheGenerations.lesson;
    const extGen = options.view ? undefined : await this.captureExternalGeneration("lesson");
    const data = await this.get(
      `lessons/${lessonId}`,
      options.view ? { view: "1" } : undefined
    );
    const lesson = parseLesson(asRecord(data.lesson ?? data));
    if (options.view) {
      await this.invalidateCache(["lessons", "lesson"]);
    } else {
      await this.setReadCache("lesson", cacheKey, lesson, this.readCacheTtls.lesson, gen, extGen);
    }
    reportRead(options, lesson, "live");
    return lesson;
  }

  async fetchSlide(slideId: number, options: { view?: boolean } = {}): Promise<LessonSlide> {
    const data = await this.get(
      `lessons/slides/${slideId}`,
      options.view ? { view: "1" } : undefined
    );
    if (options.view) {
      await this.invalidateCache(["lessons", "lesson"]);
    }
    return parseLessonSlide(asRecord(data.slide ?? data));
  }

  async fetchFile(url: string, options: { signal?: AbortSignal } = {}): Promise<Response> {
    const target = new URL(url);
    if (!isDownloadableLessonFileUrl(target)) {
      throw new EdApiError(
        "api",
        0,
        "Only HTTPS files hosted on edusercontent.com can be downloaded automatically."
      );
    }

    const timeoutSignal = AbortSignal.timeout(Math.max(this.timeoutMs, 120_000));
    const signal = options.signal
      ? (typeof AbortSignal.any === "function"
          ? AbortSignal.any([options.signal, timeoutSignal])
          : options.signal)
      : timeoutSignal;

    let response: Response;
    try {
      response = await this.fetch(target, {
        headers: { Accept: "*/*" },
        redirect: "manual",
        signal
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new EdApiError("network", 0, `Failed to download the Ed file: ${detail}`);
    }

    if (response.status >= 300 && response.status < 400) {
      throw new EdApiError("upstream", response.status, "Ed file downloads cannot redirect.");
    }
    if (!response.ok) {
      throw new EdApiError(
        "upstream",
        response.status,
        `Ed file download failed (HTTP ${response.status}).`
      );
    }
    return response;
  }

  async createThread(courseId: number, input: ThreadCreateInput): Promise<Thread> {
    const data = await this.post(`courses/${courseId}/threads`, {
      jsonBody: {
        thread: {
          anonymous_comments: false,
          category: input.category ?? "",
          content: input.content,
          is_anonymous: Boolean(input.anonymous),
          is_megathread: false,
          is_pinned: false,
          is_private: Boolean(input.private),
          subcategory: "",
          subsubcategory: "",
          title: input.title,
          type: input.type
        }
      }
    });
    if (!data) {
      throw new EdApiError("upstream", 0, "Ed API returned an empty response.");
    }
    await this.invalidateCache(["threads", "thread"]);
    return parseThread(asRecord(data.thread ?? data));
  }

  async createThreadReply(threadId: number, input: CommentCreateInput): Promise<Comment> {
    return this.createComment(`threads/${threadId}/comments`, input);
  }

  async createCommentReply(commentId: number, input: CommentCreateInput): Promise<Comment> {
    return this.createComment(`comments/${commentId}/comments`, input);
  }

  async completeSlide(slideId: number): Promise<void> {
    await this.request("PUT", `lessons/slides/${slideId}/complete`, { allowEmpty: true });
    await this.invalidateCache(["lessons", "lesson", "attempts", "marking"]);
  }

  async fetchLessons(
    courseId: number,
    options: { fresh?: boolean } = {}
  ): Promise<{ lessons: Lesson[]; modules: LessonModule[] }> {
    const ttl = this.readCache ? this.readCacheTtls.lessons : this.lessonsCacheTtlMs;
    if (this.readCache && ttl > 0) {
      // When a pluggable readCache is active, use it directly as the single source of truth
      // so shared per-user caches never serve stale private cachedLessons across clients.
      const gen = this.cacheGenerations.lessons;
      return this.resolveLessonsWithCache(courseId, ttl, options.fresh === true, gen);
    }
    if (ttl > 0) {
      if (!options.fresh) {
        const memCached = this.cachedLessons.get(courseId);
        if (memCached && memCached.expiresAt > Date.now()) {
          return memCached.value;
        }
      }
      const gen = this.cacheGenerations.lessons;
      const value = this.requestLessons(courseId);
      if (this.cachedLessons.size >= LESSONS_CACHE_MAX_ENTRIES) {
        const oldest = this.cachedLessons.keys().next();
        if (!oldest.done) this.cachedLessons.delete(oldest.value);
      }
      this.cachedLessons.set(courseId, { expiresAt: Date.now() + ttl, value });
      value.then(() => {
        if (this.cacheGenerations.lessons !== gen && this.cachedLessons.get(courseId)?.value === value) {
          this.cachedLessons.delete(courseId);
        }
      }, () => {
        if (this.cachedLessons.get(courseId)?.value === value) {
          this.cachedLessons.delete(courseId);
        }
      });
      return value;
    }
    return this.requestLessons(courseId);
  }

  private async resolveLessonsWithCache(
    courseId: number,
    ttlMs: number,
    fresh: boolean,
    gen: number
  ): Promise<{ lessons: Lesson[]; modules: LessonModule[] }> {
    const key = String(courseId);
    if (!fresh && this.readCache) {
      const cached = await this.readCache.get<{ lessons: Lesson[]; modules: LessonModule[] }>("lessons", key);
      if (cached) return cached;
    }
    const extGen = await this.captureExternalGeneration("lessons");
    const freshData = await this.requestLessons(courseId);
    await this.setReadCache("lessons", key, freshData, ttlMs, gen, extGen);
    return freshData;
  }

  private async requestLessons(courseId: number): Promise<{ lessons: Lesson[]; modules: LessonModule[] }> {
    const data = await this.get(`courses/${courseId}/lessons`);
    const rawModules = asArray(data.modules);
    const modules: LessonModule[] = new Array(rawModules.length);
    const moduleNames = new Map<number, string>();
    for (let i = 0; i < rawModules.length; i += 1) {
      const mod = parseLessonModule(asRecord(rawModules[i]));
      modules[i] = mod;
      moduleNames.set(mod.id, mod.name);
    }
    const rawLessons = asArray(data.lessons);
    const lessons: Lesson[] = new Array(rawLessons.length);
    for (let i = 0; i < rawLessons.length; i += 1) {
      lessons[i] = parseLesson(asRecord(rawLessons[i]), moduleNames);
    }
    return { lessons, modules };
  }

  async fetchLessonAttempts(lessonId: number, userId: number): Promise<LessonAttempts> {
    const cacheKey = `${lessonId}:${userId}`;
    if (this.readCache) {
      const cached = await this.readCache.get<LessonAttempts>("attempts", cacheKey);
      if (cached) return cached;
    }
    const gen = this.cacheGenerations.attempts;
    const extGen = await this.captureExternalGeneration("attempts");
    const data = await this.get(`lessons/${lessonId}/attempts/${userId}`);
    const finalId = asInt(data.final_id);
    const result: LessonAttempts = {
      attempts: asArray(data.attempts).map((entry) => parseLessonAttempt(asRecord(entry))),
      finalId: finalId > 0 ? finalId : null
    };
    await this.setReadCache("attempts", cacheKey, result, this.readCacheTtls.attempts, gen, extGen);
    return result;
  }

  async fetchLessonMarkingStatus(lessonId: number, attemptId: number): Promise<LessonMarkingStatus> {
    const cacheKey = `${lessonId}:${attemptId}`;
    if (this.readCache) {
      const cached = await this.readCache.get<LessonMarkingStatus>("marking", cacheKey);
      if (cached) return cached;
    }
    const gen = this.cacheGenerations.marking;
    const extGen = await this.captureExternalGeneration("marking");
    const data = await this.get(`lessons/${lessonId}/marking_status`, { attempt: String(attemptId) });
    const result = asRecord(data.attempt_result);
    const totals = Object.values(asRecord(data.slide_totals)).map(asFiniteNumber);
    const marking: LessonMarkingStatus = {
      mark: asFiniteNumber(result.mark),
      // One unreadable total makes the maximum unknown, so report none rather than a short sum.
      slideTotals: totals.every((total): total is number => total !== null && total >= 0) ? totals : [],
      unmarkedUserIds: asArray(data.lesson_markable_marking_status)
        .flatMap((entry) => asArray(asRecord(entry).unmarked_user_ids).map(asInt)),
      userId: asInt(result.user_id)
    };
    await this.setReadCache("marking", cacheKey, marking, this.readCacheTtls.marking, gen, extGen);
    return marking;
  }

  async fetchSlideQuestionResponses(slideId: number): Promise<LessonQuestionResponse[]> {
    const data = await this.get(`lessons/slides/${slideId}/questions/responses`);
    return asArray(data.responses).map((entry) =>
      parseLessonQuestionResponse(asRecord(entry))
    );
  }

  async fetchSlideQuestions(slideId: number): Promise<LessonQuestion[]> {
    const data = await this.get(`lessons/slides/${slideId}/questions`);
    return asArray(data.questions).map((entry) => parseLessonQuestion(asRecord(entry)));
  }

  async threadAction(
    threadId: number,
    action: ThreadAction,
    options: { commentId?: number } = {}
  ): Promise<void> {
    if (options.commentId !== undefined && action !== "upvote" && action !== "unvote") {
      throw new Error("Only vote actions accept a comment target.");
    }
    const target = options.commentId === undefined
      ? `threads/${threadId}`
      : `comments/${options.commentId}`;
    const endpoint = action === "unwatch" ? "watch"
      : action === "mark-read" ? "read"
      : action === "mark-unread" ? "unread" : action;
    await this.post(`${target}/${endpoint}`, {
      allowEmpty: true,
      ...(action === "watch" || action === "unwatch"
        ? { jsonBody: { state: action === "watch" } } : {}),
    });
    await this.invalidateCache(["threads", "thread"]);
  }

  async markAllThreadsRead(courseId: number): Promise<void> {
    await this.post(`courses/${courseId}/threads/read_all`, { allowEmpty: true });
    await this.invalidateCache(["threads", "thread"]);
  }

  async fetchThread(threadId: number, options: ReadOptions = {}): Promise<Thread> {
    const cacheKey = `id:${threadId}`;
    if (!options.fresh && this.readCache) {
      const cached = await this.readCache.get<Thread>("thread", cacheKey);
      if (cached) {
        reportRead(options, cached, "cache");
        return cached;
      }
    }
    const gen = this.cacheGenerations.thread;
    const extGen = await this.captureExternalGeneration("thread");
    const data = await this.get(`threads/${threadId}`);
    const users = buildUsersMap(asArray(data.users));
    const thread = parseThread(asRecord(data.thread ?? data), users);
    await this.setReadCache("thread", cacheKey, thread, this.readCacheTtls.thread, gen, extGen);
    reportRead(options, thread, "live");
    return thread;
  }

  private async fetchThreadsRawPage(
    courseId: number,
    options: { fresh?: boolean; limit?: number; offset?: number; sort?: string }
  ): Promise<RawThreadsPagePayload & { fromCache: boolean }> {
    const limit = Math.min(options.limit ?? 30, 100);
    const offset = options.offset ?? 0;
    const sort = options.sort ?? "new";
    const cacheKey = `${courseId}:${limit}:${offset}:${sort}`;

    if (!options.fresh && this.readCache) {
      const cached = await this.readCache.get<RawThreadsPagePayload>("threads", cacheKey);
      if (cached) return { ...cached, fromCache: true };
    }

    const gen = this.cacheGenerations.threads;
    const extGen = await this.captureExternalGeneration("threads");
    const data = await this.get(`courses/${courseId}/threads`, {
      limit: String(limit),
      offset: String(offset),
      sort
    });
    const rawThreads = Array.isArray(data.threads) ? data.threads : Array.isArray(data) ? data : [];
    const rawUsers = asArray(data.users);
    const payload: RawThreadsPagePayload = { rawThreads, rawUsers };
    await this.setReadCache("threads", cacheKey, payload, this.readCacheTtls.threads, gen, extGen);
    return { ...payload, fromCache: false };
  }

  threadUrl(thread: Thread): string | undefined {
    const region = Object.entries(ED_REGIONS).find(([, value]) => value.apiBaseUrl === this.apiBaseUrl)?.[0];
    return region && thread.courseId && thread.id
      ? `https://edstem.org/${region}/courses/${thread.courseId}/discussion/${thread.id}`
      : undefined;
  }

  /** Bind continuation positions to this Ed token and region without storing server state. */
  async threadCursorTag(payload: string): Promise<string> {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", encoder.encode(this.token),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const message = JSON.stringify(["ed-thread-v1", this.apiBaseUrl, payload]);
    const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
    return Array.from(new Uint8Array(signature, 0, 16), byte => byte.toString(16).padStart(2, "0")).join("");
  }

  async fetchThreads(
    courseId: number,
    options: { fresh?: boolean; limit?: number; offset?: number; sort?: string } = {}
  ): Promise<Thread[]> {
    const { threads } = await this.fetchThreadsPageWithMeta(courseId, options);
    return threads;
  }

  async fetchThreadsPageWithMeta(
    courseId: number,
    options: { fresh?: boolean; limit?: number; offset?: number; sort?: string } = {}
  ): Promise<ThreadsPageWithMeta> {
    const { fromCache, rawThreads, rawUsers } = await this.fetchThreadsRawPage(courseId, options);
    const users = buildUsersMap(rawUsers);
    const threads: Thread[] = new Array(rawThreads.length);
    for (let i = 0; i < rawThreads.length; i += 1) {
      threads[i] = parseThread(asRecord(rawThreads[i]), users);
    }
    return { fromCache, threads };
  }

  /**
   * Fetch a thread page and apply `rawFilter` directly against raw JSON records,
   * constructing normalized Thread objects and the users map ONLY for matching rows.
   */
  async fetchFilteredThreadsPage(
    courseId: number,
    options: { fresh?: boolean; limit?: number; offset?: number; sort?: string },
    rawFilter: RawThreadFilter
  ): Promise<FilteredThreadsPage> {
    const { fromCache, rawThreads, rawUsers } = await this.fetchThreadsRawPage(courseId, options);
    const rawCount = rawThreads.length;

    let passedSinceCutoff = false;
    if (rawFilter.sinceMs !== undefined) {
      for (let i = rawCount - 1; i >= 0; i -= 1) {
        const raw = asRecord(rawThreads[i]);
        if (!raw.is_pinned) {
          const createdStr = typeof raw.created_at === "string" ? raw.created_at : "";
          if (createdStr) {
            const created = Date.parse(createdStr);
            passedSinceCutoff = !Number.isNaN(created) && created < rawFilter.sinceMs;
          }
          break;
        }
      }
    }

    const matches: Thread[] = [];
    let users: Map<number, User> | undefined;
    for (let i = 0; i < rawCount; i += 1) {
      const raw = asRecord(rawThreads[i]);
      if (!rawFilter.matchesRaw(raw)) continue;
      users ??= buildUsersMap(rawUsers);
      matches.push(parseThread(raw, users));
    }

    return { fromCache, matches, passedSinceCutoff, rawCount };
  }

  async fetchUser(options?: { fresh?: boolean }): Promise<UserWithCourses> {
    if (!options?.fresh && this.cachedUser && this.cachedUser.expiresAt > Date.now()) {
      return this.cachedUser.value;
    }
    const gen = this.cacheGenerations.user;
    const value = this.requestUser(gen);
    if (this.userCacheTtlMs > 0) {
      this.cachedUser = { expiresAt: Date.now() + this.userCacheTtlMs, value };
      // A failed lookup or one invalidated while in-flight must not remain cached.
      value.then(() => {
        if (this.cacheGenerations.user !== gen && this.cachedUser?.value === value) {
          this.cachedUser = undefined;
        }
      }, () => {
        if (this.cachedUser?.value === value) this.cachedUser = undefined;
      });
    }
    return value;
  }

  async fetchUserActivity(
    userId: number,
    options: { courseId?: number; filterType?: string; limit?: number; offset?: number } = {}
  ): Promise<unknown[]> {
    const params: Record<string, string> = {
      filter: options.filterType ?? "all",
      limit: String(Math.min(options.limit ?? 30, 50)),
      offset: String(options.offset ?? 0)
    };
    if (options.courseId) {
      params.course_id = String(options.courseId);
    }
    const data = await this.get(`users/${userId}/profile/activity`, params);
    return asArray(data.items);
  }

  async submitSlide(slideId: number): Promise<SlideSubmitResult> {
    const data = await this.post(`lessons/slides/${slideId}/questions/submit_all`, {
      allowEmpty: true,
      jsonBody: {}
    });
    await this.invalidateCache(["lessons", "lesson", "attempts", "marking"]);

    if (!data) {
      return { submitted: true };
    }

    return {
      submitted: Boolean(data.submitted)
    };
  }

  async submitSlideAnswer(
    questionId: number,
    choices: number[],
    options: { amend?: boolean } = {}
  ): Promise<SlideAnswerResult> {
    const data = await this.post(`lessons/slides/questions/${questionId}/responses`, {
      jsonBody: choices,
      params: options.amend ? { amend: "1" } : undefined
    });
    await this.invalidateCache(["lessons", "lesson", "attempts", "marking"]);
    if (!data) {
      throw new EdApiError("upstream", 0, "Ed API returned an empty response.");
    }

    return {
      correct: typeof data.correct === "boolean" ? data.correct : null,
      explanation: data.explanation ?? null,
      slideCompleted: Boolean(data.slide_completed),
      solution: data.solution ?? null
    };
  }

  private async requestUser(gen: number): Promise<UserWithCourses> {
    const data = await this.get("user");
    const userData = asRecord(data.user);
    const user = parseUser(userData);
    const courses = asArray(data.courses).map((enrollment) => {
      const record = asRecord(enrollment);
      const course = asRecord(record.course);
      const role = asRecord(record.role);
      return parseCourse(course, asString(role.role));
    });
    const result: UserWithCourses = { courses, user };
    if (this.cacheGenerations.user === gen) {
      await this.onUserFetched?.(result);
    }
    return result;
  }

  private async createComment(path: string, input: CommentCreateInput): Promise<Comment> {
    const data = await this.post(path, {
      jsonBody: {
        comment: {
          content: input.content,
          is_anonymous: Boolean(input.anonymous),
          is_private: Boolean(input.private),
          type: input.type
        }
      }
    });
    if (!data) {
      throw new EdApiError("upstream", 0, "Ed API returned an empty response.");
    }
    await this.invalidateCache(["threads", "thread"]);
    return parseComment(asRecord(data.comment ?? data));
  }

  private async get(
    path: string,
    params?: Record<string, string>
  ): Promise<Record<string, unknown>> {
    const payload = await this.request("GET", path, { params });
    return payload ?? EMPTY_RECORD;
  }

  private async post(
    path: string,
    options: {
      allowEmpty?: boolean;
      jsonBody?: unknown;
      params?: Record<string, string>;
    } = {}
  ): Promise<Record<string, unknown> | null> {
    return this.request("POST", path, options);
  }

  private async request(
    method: "GET" | "POST" | "PUT",
    path: string,
    options: {
      allowEmpty?: boolean;
      jsonBody?: unknown;
      params?: Record<string, string>;
    } = {}
  ): Promise<Record<string, unknown> | null> {
    const url = new URL(path.replace(/^\/+/, ""), this.apiBaseUrl);
    if (options.params) {
      for (const [key, value] of Object.entries(options.params)) {
        url.searchParams.set(key, value);
      }
    }

    let response = await this.send(method, url, options.jsonBody);
    // Only reads are safe to repeat; a retried write could duplicate the mutation.
    for (
      let attempt = 0;
      method === "GET" && attempt < this.maxRetries && RETRYABLE_STATUS.has(response.status);
      attempt += 1
    ) {
      await this.sleep(retryDelayMs(response, attempt, this.retryBaseDelayMs));
      response = await this.send(method, url, options.jsonBody);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location") ?? "an unknown location";
      throw new EdApiError(
        "base_url",
        response.status,
        `Ed API base URL redirected to ${location}. Set EDSTEM_BASE_URL to a valid JSON API endpoint.`
      );
    }

    // Parse rawBody at most ONCE (previously parsed twice on every successful response).
    const rawBody = await response.text();
    const isBlank = rawBody.length === 0 || (rawBody.length < 32 && rawBody.trim().length === 0);
    const payload = isBlank ? null : safeParseJson(rawBody);

    if (!response.ok) {
      const code = payload ? asString(payload.code) : "";
      const message = payload ? asString(payload.message) : "";

      if (response.status === 400 || response.status === 401 || response.status === 403) {
        if (code === "bad_token" || response.status === 401) {
          await this.invalidateCache();
          throw new EdAuthExpiredError(
            response.status,
            `Authentication failed (HTTP ${response.status}). Check your Ed API token.`
          );
        }
        throw new EdApiError("api", response.status, formatApiError(response.status, message), code);
      }

      if (response.status === 404) {
        throw new EdApiError("api", response.status, message || `Not found: ${path}`, code);
      }

      throw new EdApiError("upstream", response.status, formatApiError(response.status, message), code);
    }

    if (isBlank || (!payload && rawBody.trim().length === 0)) {
      if (options.allowEmpty) {
        return null;
      }
      throw new EdApiError(
        "base_url",
        response.status,
        "Ed API returned a non-JSON response. Set EDSTEM_BASE_URL to a valid JSON API endpoint."
      );
    }

    if (!payload) {
      throw new EdApiError(
        "base_url",
        response.status,
        "Ed API returned a non-JSON response. Set EDSTEM_BASE_URL to a valid JSON API endpoint."
      );
    }

    return payload;
  }

  private async send(
    method: "GET" | "POST" | "PUT",
    url: URL,
    jsonBody: unknown
  ): Promise<Response> {
    // Traced per attempt, so --verbose shows each retry.
    const startedAt = this.trace ? Date.now() : 0;
    try {
      const response = await this.fetch(url, {
        body: jsonBody === undefined ? undefined : JSON.stringify(jsonBody),
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${this.token}`,
          ...(jsonBody === undefined ? {} : { "Content-Type": "application/json" })
        },
        method,
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs)
      });
      this.trace?.({ method, url: url.toString(), status: response.status, ms: Date.now() - startedAt });
      return response;
    } catch (error) {
      this.trace?.({ method, url: url.toString(), status: 0, ms: Date.now() - startedAt });
      const detail = error instanceof Error ? error.message : String(error);
      throw new EdApiError("network", 0, `Failed to reach the Ed API: ${detail}`);
    }
  }
}

function retryDelayMs(response: Response, attempt: number, baseDelayMs: number): number {
  const backoffMs = baseDelayMs * 2 ** attempt;
  const retryAfterSeconds = Number(response.headers.get("retry-after"));
  const retryAfterMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
    ? retryAfterSeconds * 1000
    : 0;
  return Math.max(backoffMs, retryAfterMs);
}

function readEnvironmentValue(name: string): string | undefined {
  return typeof process === "undefined" ? undefined : process.env[name];
}

function safeParseJson(rawBody: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(rawBody));
  } catch {
    return null;
  }
}

function formatApiError(statusCode: number, message: string): string {
  if (message) {
    return `Ed API error (HTTP ${statusCode}): ${message}`;
  }
  return `Ed API error (HTTP ${statusCode})`;
}

function buildUsersMap(entries: unknown[]): Map<number, User> {
  if (entries.length === 0) return EMPTY_USERS_MAP;
  const users = new Map<number, User>();
  for (let i = 0; i < entries.length; i += 1) {
    const user = parseUser(asRecord(entries[i]));
    if (user.id > 0) users.set(user.id, user);
  }
  return users;
}

function embeddedUser(value: unknown): User | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const user = parseUser(value as Record<string, unknown>);
  return user.id > 0 ? user : null;
}

function parseUser(data: Record<string, unknown>): User {
  return {
    avatar: asString(data.avatar),
    courseRole: asString(data.course_role),
    email: asString(data.email),
    id: asInt(data.id),
    name: asString(data.name),
    role: asString(data.role)
  };
}

function parseCourse(data: Record<string, unknown>, role = ""): Course {
  return {
    code: asString(data.code),
    id: asInt(data.id),
    name: asString(data.name),
    role,
    session: asString(data.session),
    status: asString(data.status),
    year: asString(data.year)
  };
}

function parseLessonModule(data: Record<string, unknown>): LessonModule {
  return {
    courseId: asInt(data.course_id),
    createdAt: asString(data.created_at),
    id: asInt(data.id),
    name: asString(data.name),
    updatedAt: asString(data.updated_at),
    userId: asInt(data.user_id)
  };
}

function parseLessonSlide(data: Record<string, unknown>): LessonSlide {
  const slideData = asRecord(data.data);
  return {
    content:
      asString(data.content) ||
      asString(data.passage) ||
      asString(slideData.content) ||
      asString(slideData.passage),
    courseId: asInt(data.course_id),
    fileUrl: asString(data.file_url),
    id: asInt(data.id),
    index: asInt(data.index),
    isHidden: Boolean(data.is_hidden),
    lessonId: asInt(data.lesson_id),
    status: asString(data.status),
    title: asString(data.title),
    type: asString(data.type)
  };
}

export function isDownloadableLessonFileUrl(value: string | URL): boolean {
  try {
    const url = value instanceof URL ? value : new URL(value);
    return url.protocol === "https:" &&
      (url.hostname === "edusercontent.com" || url.hostname.endsWith(".edusercontent.com"));
  } catch {
    return false;
  }
}

function parseLessonQuestion(data: Record<string, unknown>): LessonQuestion {
  const question = asRecord(data.data);
  return {
    answers: asArray(question.answers).map((value) => asString(value)),
    content: asString(question.content),
    ...(typeof question.template === "string" ? { template: question.template } : {}),
    explanation: asString(question.explanation),
    id: asInt(data.id),
    index: asInt(data.index),
    isAssessed: Boolean(question.assessed),
    isFormatted: Boolean(question.formatted),
    lessonMarkableId: asInt(data.lesson_markable_id),
    multipleSelection: Boolean(question.multiple_selection),
    slideId: asInt(data.lesson_slide_id),
    solution: asArray(question.solution).map((value) => asInt(value)),
    type: asString(question.type)
  };
}

function parseLessonAttempt(data: Record<string, unknown>): LessonAttempt {
  return {
    id: asInt(data.id),
    lessonId: asInt(data.lesson_id),
    markOverride: asFiniteNumber(data.mark_override),
    submittedAt: asString(data.submitted_at),
    userId: asInt(data.user_id)
  };
}

function parseLessonQuestionResponse(data: Record<string, unknown>): LessonQuestionResponse {
  const correct = data.correct;
  return {
    correct: typeof correct === "boolean" ? correct : null,
    createdAt: asString(data.created_at),
    data: data.data ?? null,
    questionId: asInt(data.question_id),
    userId: asInt(data.user_id)
  };
}

function parseLesson(
  data: Record<string, unknown>,
  moduleNames: Map<number, string> = EMPTY_MODULE_NAMES
): Lesson {
  const moduleId = asInt(data.module_id);
  const rawSlides = asArray(data.slides);
  const slides: LessonSlide[] = rawSlides.length === 0
    ? []
    : rawSlides.map((entry) => parseLessonSlide(asRecord(entry)));
  return {
    availableAt: asString(data.effective_available_at) || asString(data.available_at),
    courseId: asInt(data.course_id),
    createdAt: asString(data.created_at),
    dueAt: asString(data.effective_due_at) || asString(data.due_at),
    id: asInt(data.id),
    isHidden: Boolean(data.is_hidden),
    isTimed: Boolean(data.is_timed),
    isUnlisted: Boolean(data.is_unlisted),
    kind: asString(data.kind),
    lockedAt: asString(data.effective_locked_at) || asString(data.locked_at),
    moduleId,
    moduleName: asString(data.module_name) || moduleNames.get(moduleId) || "",
    number: asInt(data.number),
    openable: Boolean(data.openable),
    openableWithoutAttempt: Boolean(data.openable_without_attempt),
    outline: asString(data.outline),
    slideCount: asInt(data.slide_count),
    slides,
    solutionsAt:
      asString(data.effective_solutions_at) || asString(data.solutions_at),
    state: asString(data.state),
    status: asString(data.status),
    submittedAt: asString(data.submitted_at),
    title: asString(data.title),
    type: asString(data.type),
    updatedAt: asString(data.updated_at)
  };
}

function parseThread(
  data: Record<string, unknown>,
  usersMap: Map<number, User> = EMPTY_USERS_MAP
): Thread {
  const userId = asInt(data.user_id);
  const rawAnswers = asArray(data.answers);
  const rawComments = asArray(data.comments);
  return {
    answers: rawAnswers.length === 0 ? [] : rawAnswers.map((entry) => parseComment(asRecord(entry), usersMap)),
    category: asString(data.category),
    // A thread list embeds its poster as `user`; a single thread lists them in `users`.
    author: usersMap.get(userId) ?? embeddedUser(data.user),
    comments: rawComments.length === 0 ? [] : rawComments.map((entry) => parseComment(asRecord(entry), usersMap)),
    content: asString(data.content),
    courseId: asInt(data.course_id),
    createdAt: asString(data.created_at),
    document: asString(data.document),
    id: asInt(data.id),
    isAnonymous: Boolean(data.is_anonymous),
    isAnswered: Boolean(data.is_answered),
    isStaffAnswered: typeof data.is_staff_answered === "boolean" ? data.is_staff_answered : undefined,
    isEndorsed: Boolean(data.is_endorsed),
    isLocked: Boolean(data.is_locked),
    isPinned: Boolean(data.is_pinned),
    isPrivate: Boolean(data.is_private),
    // Ed omits read state on some payloads; only an explicit false means unseen.
    isSeen: data.is_seen !== false,
    isStarred: Boolean(data.is_starred),
    isWatched: typeof data.is_watched === "boolean" ? data.is_watched : null,
    vote: asInt(data.vote),
    number: asInt(data.number),
    metrics: parseThreadMetrics(data),
    subcategory: asString(data.subcategory),
    subsubcategory: asString(data.subsubcategory),
    title: asString(data.title),
    type: asString(data.type),
    updatedAt: asString(data.updated_at),
    userId
  };
}

function parseThreadMetrics(data: Record<string, unknown>): ThreadMetrics {
  return {
    flagCount: asInt(data.flag_count),
    newReplyCount: asInt(data.new_reply_count),
    replyCount: asInt(data.reply_count),
    starCount: asInt(data.star_count),
    unresolvedCount: asInt(data.unresolved_count),
    uniqueViewCount: asInt(data.unique_view_count),
    viewCount: asInt(data.view_count),
    voteCount: asInt(data.vote_count)
  };
}

function parseComment(
  data: Record<string, unknown>,
  usersMap: Map<number, User> = EMPTY_USERS_MAP
): Comment {
  const userId = asInt(data.user_id);
  const rawComments = asArray(data.comments);
  return {
    author: usersMap.get(userId) ?? null,
    comments: rawComments.length === 0 ? [] : rawComments.map((entry) => parseComment(asRecord(entry), usersMap)),
    content: asString(data.content),
    createdAt: asString(data.created_at),
    document: asString(data.document),
    id: asInt(data.id),
    isAnonymous: Boolean(data.is_anonymous),
    isEndorsed: Boolean(data.is_endorsed),
    isResolved: Boolean(data.is_resolved),
    type: asString(data.type),
    userId,
    voteCount: asInt(data.vote_count),
    vote: asInt(data.vote)
  };
}

const EMPTY_ARRAY: unknown[] = [];

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : EMPTY_ARRAY;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asInt(value: unknown): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.trunc(value) : 0;
  }
  if (value === undefined || value === null || value === "") return 0;
  return Number.parseInt(String(value), 10) || 0;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : EMPTY_RECORD;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}
