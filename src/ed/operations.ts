import { EdApiError, EdAuthExpiredError, type EdClient } from "./client.js";
import {
  compileRawThreadFilter,
  compileThreadFilter,
  hasThreadFilters,
  isThreadOlderThan,
  parseSince,
  type ThreadFilterOptions,
} from "./filter.js";
import type { Comment, Course, Grade, Lesson, Thread, UserWithCourses } from "./models.js";

/** Hard cap on Ed requests per filtered thread listing. */
const THREAD_PAGE_CAP = 10;
/** Number of speculative parallel pages fetched per batch when scanning large forums. */
const THREAD_SPECULATIVE_BATCH = 3;
/** Concurrency for marking lessons and slides as read when --delay is 0. */
const LESSON_READ_CONCURRENCY = 4;
const SLIDE_READ_CONCURRENCY = 6;

export type CourseReference = number | string;

export interface ThreadListOptions extends ThreadFilterOptions {
  courseId: CourseReference;
  limit: number;
  offset?: number;
  sort: string;
  /** Called only when the scan cap is reached, with the next unscanned raw offset. */
  onIncomplete?: (nextOffset: number) => void;
}

export class EdInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EdInputError";
  }
}

export class EdCourseNotFoundError extends EdInputError {
  constructor(message: string) {
    super(message);
    this.name = "EdCourseNotFoundError";
  }
}

export async function listThreads(client: EdClient, options: ThreadListOptions): Promise<Thread[]> {
  assertPositive(options.limit, "--limit");
  const offset = options.offset ?? 0;
  assertNonNegative(offset, "--offset");
  const courseId = await resolveCourseId(client, options.courseId);
  if (!hasThreadFilters(options)) {
    if (options.limit <= 100) {
      return client.fetchThreads(courseId, { limit: options.limit, offset, sort: options.sort });
    }

    // A post made while paging shifts later rows, so a page can repeat earlier threads.
    const seenIds = new Set<number>();
    const threads: Thread[] = [];
    let pageOffset = offset;
    let repeatedRows = 0;
    // A full page of rows without one new thread means Ed is not advancing; stop instead of looping.
    while (threads.length < options.limit && repeatedRows < 100) {
      const page = await client.fetchThreads(courseId, {
        fresh: true,
        limit: Math.min(options.limit - threads.length, 100),
        offset: pageOffset,
        sort: options.sort,
      });
      if (page.length === 0) break;
      pageOffset += page.length;
      for (const thread of page) {
        if (seenIds.has(thread.id)) {
          repeatedRows += 1;
          continue;
        }
        repeatedRows = 0;
        seenIds.add(thread.id);
        threads.push(thread);
      }
    }
    return threads.slice(0, options.limit);
  }

  const requestSize = 100;
  const minFullPage = Math.min(100, Math.max(options.limit, 30));

  // Prefer raw-JSON pre-filtering directly on EdClient to avoid parsing non-matching rows.
  if (typeof client.fetchFilteredThreadsPage === "function") {
    const rawFilter = compileRawThreadFilter(options);
    const first = await client.fetchFilteredThreadsPage(
      courseId,
      { limit: requestSize, offset, sort: options.sort },
      rawFilter
    );
    const seenIds = new Set<number>();
    const matches: Thread[] = [];
    const appendUnique = (items: Thread[]): void => {
      for (const thread of items) {
        if (!seenIds.has(thread.id)) {
          seenIds.add(thread.id);
          matches.push(thread);
        }
      }
    };
    const pageSlices: Array<{ fromCache: boolean; limit: number; matches: Thread[]; offset: number }> = [
      { fromCache: first.fromCache, limit: requestSize, matches: first.matches, offset },
    ];
    // Once ANY page hits live Ed, all earlier cached pages are refreshed live and every
    // remaining page uses `fresh: true` so stale cached offsets never mix with live pages.
    let forceFresh = !first.fromCache;
    let cachedRefreshed = false;
    const ensureConsistentPages = async (laterFromCache: boolean): Promise<boolean> => {
      if (laterFromCache) return false;
      forceFresh = true;
      if (cachedRefreshed) return false;
      const cachedIndices: number[] = [];
      for (let i = 0; i < pageSlices.length; i += 1) {
        if (pageSlices[i]!.fromCache) cachedIndices.push(i);
      }
      if (cachedIndices.length === 0) return false;
      cachedRefreshed = true;

      const refreshed = await Promise.all(
        cachedIndices.map((idx) => {
          const slice = pageSlices[idx]!;
          return client.fetchFilteredThreadsPage(
            courseId,
            { fresh: true, limit: slice.limit, offset: slice.offset, sort: options.sort },
            rawFilter
          );
        })
      );

      let reachedEndOnCached = false;
      for (let i = 0; i < cachedIndices.length; i += 1) {
        const idx = cachedIndices[i]!;
        const fresh = refreshed[i]!;
        const slice = pageSlices[idx]!;
        pageSlices[idx] = {
          fromCache: false,
          limit: slice.limit,
          matches: fresh.matches,
          offset: slice.offset,
        };
        if (
          fresh.rawCount < (idx === 0 ? minFullPage : slice.limit) ||
          (options.sort === "new" && fresh.passedSinceCutoff)
        ) {
          reachedEndOnCached = true;
        }
      }

      seenIds.clear();
      matches.length = 0;
      for (const slice of pageSlices) {
        appendUnique(slice.matches);
      }
      return reachedEndOnCached || matches.length >= options.limit;
    };

    appendUnique(first.matches);
    if (
      matches.length >= options.limit ||
      first.rawCount < minFullPage ||
      (options.sort === "new" && first.passedSinceCutoff)
    ) {
      return matches.slice(0, options.limit);
    }

    if (first.rawCount === requestSize) {
      for (let page = 1; page < THREAD_PAGE_CAP; page += THREAD_SPECULATIVE_BATCH) {
        const batchSize = Math.min(THREAD_SPECULATIVE_BATCH, THREAD_PAGE_CAP - page);
        const batch = await Promise.allSettled(
          Array.from({ length: batchSize }, (_, idx) =>
            client.fetchFilteredThreadsPage(
              courseId,
              {
                ...(forceFresh ? { fresh: true } : {}),
                limit: requestSize,
                offset: offset + (page + idx) * requestSize,
                sort: options.sort,
              },
              rawFilter
            )
          )
        );
        // Check if ANY page in this batch hit live Ed BEFORE looping and early-returning on
        // a cached page's limit/cutoff, so cached pages never end pagination with stale data.
        const batchHasLive = batch.some(
          (outcome) => outcome.status === "fulfilled" && !outcome.value.fromCache
        );
        if (batchHasLive) {
          if (await ensureConsistentPages(false)) {
            return matches.slice(0, options.limit);
          }
        }
        for (let idx = 0; idx < batch.length; idx += 1) {
          const outcome = batch[idx]!;
          if (outcome.status === "rejected") {
            throw outcome.reason;
          }
          const pageOffset = offset + (page + idx) * requestSize;
          let result = outcome.value;
          // If an earlier page in this batch triggered live mode, re-fetch any sibling
          // page in the same batch that had returned from cache.
          if (forceFresh && result.fromCache) {
            result = await client.fetchFilteredThreadsPage(
              courseId,
              { fresh: true, limit: requestSize, offset: pageOffset, sort: options.sort },
              rawFilter
            );
          }
          if (await ensureConsistentPages(result.fromCache)) {
            return matches.slice(0, options.limit);
          }
          pageSlices.push({
            fromCache: result.fromCache,
            limit: requestSize,
            matches: result.matches,
            offset: pageOffset,
          });
          appendUnique(result.matches);
          if (
            matches.length >= options.limit ||
            result.rawCount < requestSize ||
            (options.sort === "new" && result.passedSinceCutoff)
          ) {
            return matches.slice(0, options.limit);
          }
        }
      }
      options.onIncomplete?.(offset + THREAD_PAGE_CAP * requestSize);
      return matches.slice(0, options.limit);
    }

    const stride = first.rawCount;
    let nextOffset = offset + stride;
    for (let page = 1; page < THREAD_PAGE_CAP; page += 1) {
      const pageOffset = offset + page * stride;
      const result = await client.fetchFilteredThreadsPage(
        courseId,
        {
          ...(forceFresh ? { fresh: true } : {}),
          limit: requestSize,
          offset: pageOffset,
          sort: options.sort,
        },
        rawFilter
      );
      if (await ensureConsistentPages(result.fromCache)) {
        return matches.slice(0, options.limit);
      }
      pageSlices.push({
        fromCache: result.fromCache,
        limit: requestSize,
        matches: result.matches,
        offset: pageOffset,
      });
      appendUnique(result.matches);
      nextOffset = pageOffset + result.rawCount;
      if (
        matches.length >= options.limit ||
        result.rawCount < stride ||
        (options.sort === "new" && result.passedSinceCutoff)
      ) {
        return matches.slice(0, options.limit);
      }
    }
    options.onIncomplete?.(nextOffset);
    return matches.slice(0, options.limit);
  }

  // Fallback for mocked EdClients that only implement fetchThreads().
  const matchesFilter = compileThreadFilter(options);
  const matches: Thread[] = [];
  const collect = (page: Thread[]): void => {
    for (let i = 0; i < page.length; i += 1) {
      const thread = page[i]!;
      if (matchesFilter(thread)) matches.push(thread);
    }
  };

  const firstPage = await client.fetchThreads(courseId, {
    limit: requestSize,
    offset,
    sort: options.sort,
  });
  collect(firstPage);
  if (
    matches.length >= options.limit ||
    firstPage.length < minFullPage ||
    (options.sort === "new" && passedSince(firstPage, options.since))
  ) {
    return matches.slice(0, options.limit);
  }

  // Full 100-item page from Ed: speculatively fetch batches of 3 pages in parallel.
  if (firstPage.length === requestSize) {
    for (let page = 1; page < THREAD_PAGE_CAP; page += THREAD_SPECULATIVE_BATCH) {
      const batchSize = Math.min(THREAD_SPECULATIVE_BATCH, THREAD_PAGE_CAP - page);
      const batch = await Promise.allSettled(
        Array.from({ length: batchSize }, (_, idx) =>
          client.fetchThreads(courseId, {
            limit: requestSize,
            offset: offset + (page + idx) * requestSize,
            sort: options.sort,
          })
        )
      );
      for (const outcome of batch) {
        if (outcome.status === "rejected") {
          throw outcome.reason;
        }
        const threads = outcome.value;
        collect(threads);
        if (
          matches.length >= options.limit ||
          threads.length < requestSize ||
          (options.sort === "new" && passedSince(threads, options.since))
        ) {
          return matches.slice(0, options.limit);
        }
      }
    }
    options.onIncomplete?.(offset + THREAD_PAGE_CAP * requestSize);
    return matches.slice(0, options.limit);
  }

  // Upstream returned a smaller fixed page size (e.g. 30): preserve exact stride sequentially.
  const stride = firstPage.length;
  let nextOffset = offset + stride;
  for (let page = 1; page < THREAD_PAGE_CAP; page += 1) {
    const pageOffset = offset + page * stride;
    const threads = await client.fetchThreads(courseId, {
      limit: requestSize,
      offset: pageOffset,
      sort: options.sort,
    });
    collect(threads);
    nextOffset = pageOffset + threads.length;
    if (
      matches.length >= options.limit ||
      threads.length < stride ||
      (options.sort === "new" && passedSince(threads, options.since))
    ) {
      return matches.slice(0, options.limit);
    }
  }
  options.onIncomplete?.(nextOffset);
  return matches.slice(0, options.limit);
}

/** Parse a --since / since value into a cutoff, reporting failures as usage errors. */
export function parseSinceValue(value: string): Date {
  try {
    return parseSince(value);
  } catch (error) {
    throw new EdInputError(error instanceof Error ? error.message : String(error));
  }
}

/**
 * On a newest-first page, an older last thread means every later page is older too.
 * Ed keeps pinned threads first whatever their date, so they never end the walk.
 */
export function passedSince(threads: Thread[], since: Date | undefined): boolean {
  if (!since) return false;
  for (let i = threads.length - 1; i >= 0; i -= 1) {
    const thread = threads[i]!;
    if (!thread.isPinned) {
      return isThreadOlderThan(thread, since);
    }
  }
  return false;
}

export function parseThreadReference(
  reference: string
): { kind: "id"; threadId: number } | { kind: "course"; courseRef: string; number: number } {
  const normalized = reference.trim();
  if (/^\d+$/.test(normalized)) {
    return { kind: "id", threadId: Number(normalized) };
  }

  const match = /^(.+)#(\d+)$/.exec(normalized);
  if (match) {
    return { kind: "course", courseRef: match[1] ?? "", number: Number(match[2]) };
  }

  throw new EdInputError(
    "Thread reference must be a thread ID or course ID/code followed by #number"
  );
}

export async function resolveThread(
  client: EdClient,
  reference: string,
  options?: { fresh?: boolean }
): Promise<Thread> {
  const parsed = parseThreadReference(reference);
  if (parsed.kind === "id") {
    return options?.fresh ? client.fetchThread(parsed.threadId, options) : client.fetchThread(parsed.threadId);
  }
  const courseId = await resolveCourseId(client, parsed.courseRef, options);
  return options?.fresh
    ? client.fetchCourseThread(courseId, parsed.number, options)
    : client.fetchCourseThread(courseId, parsed.number);
}

/** Ed replies to a question thread default to an answer; other threads take comments. */
export function defaultReplyType(threadType: string): "answer" | "comment" {
  return threadType.trim().toLowerCase() === "question" ? "answer" : "comment";
}

/**
 * Ed accepts a reply under any comment ID, so a mismatched ID would post to another
 * thread while we report the requested one.
 */
export function assertCommentInThread(thread: Thread, commentId: number): Comment {
  const comment = findComment(thread.answers, commentId) ?? findComment(thread.comments, commentId);
  if (!comment) {
    throw new EdInputError(`Comment ${commentId} does not belong to thread ${thread.id}.`);
  }
  return comment;
}

function findComment(comments: Comment[], commentId: number): Comment | undefined {
  for (const comment of comments) {
    if (comment.id === commentId) return comment;
    const nested = findComment(comment.comments, commentId);
    if (nested) return nested;
  }
  return undefined;
}

export interface LessonListOptions {
  fresh?: boolean;
  lessonType?: string;
  module?: string;
  state?: string;
  status?: string;
}

export async function listLessons(
  client: EdClient,
  courseReference: CourseReference,
  options: LessonListOptions = {}
): Promise<Lesson[]> {
  const courseId = await resolveCourseId(client, courseReference, options.fresh ? { fresh: true } : undefined);
  const { lessons } = options.fresh
    ? await client.fetchLessons(courseId, { fresh: true })
    : await client.fetchLessons(courseId);
  if (lessons.length === 0) {
    return [];
  }

  const moduleQuery = normalizeFilter(options.module);
  const lessonTypeQuery = normalizeFilter(options.lessonType);
  const stateQuery = normalizeFilter(options.state);
  const statusQuery = normalizeFilter(options.status);

  assertKnownModule(lessons, moduleQuery, options.module);
  assertKnownLessonValue(lessons, "type", lessonTypeQuery, options.lessonType);
  assertKnownLessonValue(lessons, "state", stateQuery, options.state);
  assertKnownLessonValue(lessons, "status", statusQuery, options.status);

  if (!moduleQuery && !lessonTypeQuery && !stateQuery && !statusQuery) {
    return lessons;
  }

  return lessons.filter((lesson) =>
    matchesModule(lesson, moduleQuery) &&
    matchesLessonValue(lesson, "type", lessonTypeQuery) &&
    matchesLessonValue(lesson, "state", stateQuery) &&
    matchesLessonValue(lesson, "status", statusQuery)
  );
}

function normalizeFilter(value?: string): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized && normalized !== "all" ? normalized : undefined;
}

function assertKnownModule(
  lessons: Lesson[],
  query: string | undefined,
  input: string | undefined
): void {
  if (
    !query ||
    lessons.some((lesson) => matchesModule(lesson, query))
  ) {
    return;
  }

  const modules = new Map<number, string>();
  for (const lesson of lessons) {
    modules.set(lesson.moduleId, lesson.moduleName);
  }
  const available = [...modules]
    .map(([id, name]) => `${id} (${name})`)
    .join(", ");
  throw unknownLessonFilter("module", input, available);
}

function assertKnownLessonValue(
  lessons: Lesson[],
  field: "type" | "state" | "status",
  query: string | undefined,
  input: string | undefined
): void {
  if (!query || lessons.some((lesson) => matchesLessonValue(lesson, field, query))) {
    return;
  }

  const available = [...new Set(lessons.map((lesson) => lesson[field]).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right))
    .join(", ");
  throw unknownLessonFilter(field, input, available);
}

function matchesModule(lesson: Lesson, query: string | undefined): boolean {
  return !query ||
    String(lesson.moduleId) === query ||
    lesson.moduleName.toLowerCase().includes(query);
}

function matchesLessonValue(
  lesson: Lesson,
  field: "type" | "state" | "status",
  query: string | undefined
): boolean {
  return !query || lesson[field].toLowerCase() === query;
}

function unknownLessonFilter(field: string, input: string | undefined, available: string): EdInputError {
  return new EdInputError(
    `Unknown lesson ${field} ${JSON.stringify(input?.trim())}. Available values: ${available}. ` +
    'Use "all" or omit the filter to include every value.'
  );
}

export async function listCurrentActivity(
  client: EdClient,
  options: { courseId?: CourseReference; filterType?: string; limit: number }
): Promise<unknown[]> {
  assertPositive(options.limit, "--limit");
  const { courses, user } = await client.fetchUser();
  const courseId = options.courseId === undefined
    ? undefined
    : resolveCourseIdFromCourses(options.courseId, courses);
  return client.fetchUserActivity(user.id, { ...options, courseId });
}

export async function resolveCourseId(
  client: EdClient,
  reference: CourseReference,
  options?: { fresh?: boolean }
): Promise<number> {
  const id = directCourseId(reference);
  if (id !== undefined) {
    return id;
  }
  const { courses } = options?.fresh ? await client.fetchUser({ fresh: true }) : await client.fetchUser();
  return resolveCourseIdFromCourses(reference, courses);
}

export async function resolveCourse(
  client: EdClient,
  reference: CourseReference
): Promise<Course> {
  const { courses } = await client.fetchUser();
  const id = directCourseId(reference);
  if (id !== undefined) {
    const course = courses.find((candidate) => candidate.id === id);
    if (course) return course;
    throw new EdCourseNotFoundError(`Unknown course ID ${id}.`);
  }
  return resolveCourseCode(reference, courses);
}

function resolveCourseIdFromCourses(reference: CourseReference, courses: Course[]): number {
  const id = directCourseId(reference);
  if (id !== undefined) {
    return id;
  }

  return resolveCourseCode(reference, courses).id;
}

/**
 * A reference is matched against the site's own list, never against an assumed code
 * format. Ed's code often carries the teaching period ("CODE 2026 S2"), so the code a
 * student actually types is its leading token; the unit name is matched too, because
 * that is the other name the unit is known by. Tiers are tried in order so an exact
 * code always beats a substring.
 */
function resolveCourseCode(reference: CourseReference, courses: Course[]): Course {
  const query = String(reference).trim().toLowerCase();
  const tiers: ((course: Course) => boolean)[] = [
    (course) => lower(course.code) === query,
    (course) => firstToken(course.code) === query,
    (course) => lower(course.name) === query,
    (course) => lower(course.code).includes(query) || lower(course.name).includes(query),
  ];

  // Short-circuit on the first matching tier instead of eagerly evaluating all 4 tiers.
  for (const tier of tiers) {
    const matches = courses.filter(tier);
    if (matches.length === 0) continue;
    if (matches.length === 1 && matches[0]) return matches[0];
    const sorted = [...matches].sort((left, right) => left.id - right.id);
    throw new EdInputError(
      `Unit ${JSON.stringify(String(reference).trim())} is ambiguous. Matching units: ` +
      `${sorted.map(formatCourseChoice).join(", ")}. Use a unit ID.`
    );
  }

  const available = courses.map(formatCourseName).filter(Boolean).join(", ");
  throw new EdCourseNotFoundError(
    `No unit matches ${JSON.stringify(String(reference).trim())}. Your units: ${available || "none"}.`
  );
}

function lower(value: string | undefined): string {
  return (value ?? "").toLowerCase();
}

function firstToken(code: string | undefined): string {
  return lower(code).trim().split(/\s+/u)[0] ?? "";
}

function formatCourseName(course: Course): string {
  return course.code || course.name || String(course.id);
}

function formatCourseChoice(course: Course): string {
  const details = [course.code, course.year, course.session, course.status].filter(Boolean).join(", ");
  return details ? `${course.id} (${details})` : String(course.id);
}

function directCourseId(reference: CourseReference): number | undefined {
  if (typeof reference === "number") {
    assertPositive(reference, "course ID");
    return reference;
  }

  const value = reference.trim();
  if (!value) {
    throw new EdInputError("Course ID or code must not be empty");
  }
  if (!/^\d+$/.test(value)) {
    return undefined;
  }

  const id = Number(value);
  assertPositive(id, "course ID");
  return id;
}

export interface LessonReadResult {
  completedSlides: number;
  error?: string;
  id: number;
  partial?: boolean;
  slideCount: number;
  status: string;
  success: boolean;
  title: string;
  viewedSlides: number;
}

export async function readLessons(
  client: EdClient,
  courseId: CourseReference,
  queries: string[],
  options: { all?: boolean; delaySeconds?: number } = {}
): Promise<LessonReadResult[]> {
  const delaySeconds = options.delaySeconds ?? 0;
  if (delaySeconds < 0) {
    throw new EdInputError("--delay must be greater than or equal to 0");
  }
  const normalizedQueries = queries.map((query) => query.trim().toLowerCase()).filter(Boolean);
  if (normalizedQueries.length === 0 && !options.all) {
    throw new EdInputError(
      "Give at least one query, or ask for all lessons, to mark lessons as read."
    );
  }
  // Always resolve course and fetch the lesson list live before selecting write targets.
  const resolvedCourseId = await resolveCourseId(client, courseId, { fresh: true });
  const lessons = (await listLessons(client, resolvedCourseId, { fresh: true }))
    .filter((lesson) => matchesLessonQueries(lesson, normalizedQueries));

  if (delaySeconds > 0 || lessons.length <= 1) {
    const results: LessonReadResult[] = [];
    for (const lesson of lessons) {
      results.push(await readLesson(client, lesson, delaySeconds));
    }
    return results;
  }

  return mapInOrder(lessons, LESSON_READ_CONCURRENCY, (lesson) => readLesson(client, lesson, 0));
}

async function readLesson(client: EdClient, lesson: Lesson, delaySeconds: number): Promise<LessonReadResult> {
  let current = lesson;
  let completedSlides = 0;
  let viewedSlides = 0;
  try {
    current = await client.fetchLesson(lesson.id, { view: true });
    if (delaySeconds > 0 || current.slides.length <= 1) {
      for (const slide of current.slides) {
        if (slide.type.toLowerCase() === "quiz") {
          await client.fetchSlide(slide.id, { view: true });
          viewedSlides += 1;
        } else {
          await client.completeSlide(slide.id);
          completedSlides += 1;
        }
        if (delaySeconds > 0) {
          await delay(delaySeconds * 1000);
        }
      }
    } else {
      await mapInOrder(current.slides, SLIDE_READ_CONCURRENCY, async (slide) => {
        if (slide.type.toLowerCase() === "quiz") {
          await client.fetchSlide(slide.id, { view: true });
          viewedSlides += 1;
        } else {
          await client.completeSlide(slide.id);
          completedSlides += 1;
        }
      });
    }
    current = await client.fetchLesson(lesson.id);
    return lessonReadResult(current, completedSlides, viewedSlides, true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...lessonReadResult(current, completedSlides, viewedSlides, false),
      error: message,
      ...(completedSlides > 0 || viewedSlides > 0 ? { partial: true } : {}),
    };
  }
}

function lessonReadResult(
  lesson: Lesson,
  completedSlides: number,
  viewedSlides: number,
  success: boolean
): LessonReadResult {
  return {
    completedSlides,
    id: lesson.id,
    slideCount: lesson.slideCount || lesson.slides.length,
    status: lesson.status,
    success,
    title: lesson.title,
    viewedSlides,
  };
}

function assertPositive(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new EdInputError(`${label} must be greater than 0`);
  }
}

function assertNonNegative(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new EdInputError(`${label} must be greater than or equal to 0`);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function matchesLessonQueries(lesson: Lesson, normalizedQueries: string[]): boolean {
  if (normalizedQueries.length === 0) return true;
  const haystack = `${lesson.title} ${lesson.moduleName}`.toLowerCase();
  return normalizedQueries.every((query) => haystack.includes(query));
}

/**
 * List the signed-in user's own grades for a unit's submission lessons that match every
 * query. Read-only: it never starts, saves, or submits an attempt.
 */
export async function listGrades(
  client: EdClient,
  courseId: CourseReference,
  queries: string[]
): Promise<Grade[]> {
  const normalizedQueries = queries.map((query) => query.trim().toLowerCase()).filter(Boolean);
  const numericId = directCourseId(courseId);

  let allLessons: Lesson[];
  let userOutcome: PromiseSettledResult<UserWithCourses> | undefined;
  if (numericId !== undefined) {
    // Overlap fetchLessons and fetchUser into a single RTT when courseId is numeric,
    // deferring any fetchUser rejection until we confirm at least one attempt lesson matches.
    const [lessonsResult, settledUser] = await Promise.all([
      client.fetchLessons(numericId),
      client.fetchUser().then(
        (value): PromiseSettledResult<UserWithCourses> => ({ status: "fulfilled", value }),
        (reason): PromiseSettledResult<UserWithCourses> => ({ reason, status: "rejected" })
      ),
    ]);
    allLessons = lessonsResult.lessons;
    userOutcome = settledUser;
  } else {
    allLessons = await listLessons(client, courseId);
  }

  // Only "attempt" lessons take submissions; content lessons would cost two empty requests each.
  const lessons = allLessons
    .filter((lesson) => lesson.kind === "attempt" && matchesLessonQueries(lesson, normalizedQueries));
  if (lessons.length === 0) return [];

  let userId: number;
  if (userOutcome) {
    if (userOutcome.status === "rejected") {
      throw userOutcome.reason;
    }
    userId = userOutcome.value.user.id;
  } else {
    userId = (await client.fetchUser()).user.id;
  }
  return mapInOrder(lessons, GRADE_CONCURRENCY, async (lesson): Promise<Grade> => {
    const empty = { grade: null, lessonId: lesson.id, max: null, submittedAt: "", title: lesson.title };
    // The lesson list already carries the user's own submission time, so a lesson they never
    // submitted needs no request. Submitted ones still do: only the attempts carry mark_override,
    // and the list's latest attempt may not be the final submission after a lesson is reopened.
    if (!lesson.submittedAt) return { ...empty, status: "not_submitted" };
    try {
      return { ...empty, ...await getGrade(client, lesson.id, userId) };
    } catch (error) {
      // A rejected token or a lost connection fails every lesson, so stop instead.
      if (error instanceof EdAuthExpiredError || (error instanceof EdApiError && error.kind === "network")) {
        throw error;
      }
      return { ...empty, error: error instanceof Error ? error.message : String(error), status: "unavailable" };
    }
  });
}

/** How many lessons `listGrades` asks Ed about at once. */
export const GRADE_CONCURRENCY = 6;

/**
 * Map `items` with at most `limit` calls in flight, keeping the input order. On the first
 * rejection, stop scheduling further items and wait for all already-started workers to settle
 * before rethrowing, so partial side-effect counts are accurate and no orphan writes remain.
 */
async function mapInOrder<T, R>(items: T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  let firstError: { reason: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (!firstError && next < items.length) {
      const index = next++;
      try {
        results[index] = await map(items[index] as T);
      } catch (error) {
        firstError ??= { reason: error };
        return;
      }
    }
  };
  await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (firstError) {
    throw firstError.reason;
  }
  return results;
}

async function getGrade(
  client: EdClient,
  lessonId: number,
  userId: number
): Promise<Pick<Grade, "status"> & Partial<Grade>> {
  const { attempts, finalId } = await client.fetchLessonAttempts(lessonId, userId);
  if (finalId === null) return { status: "not_submitted" };

  const final = attempts.find((attempt) => attempt.id === finalId);
  if (!final || final.userId !== userId) {
    throw new Error(`Ed returned a final submission for lesson ${lessonId} that does not belong to you.`);
  }
  const submittedAt = final.submittedAt;

  let marking;
  try {
    marking = await client.fetchLessonMarkingStatus(lessonId, finalId);
  } catch (error) {
    // Ed answers 403 results_unreleased until staff release marks for the lesson.
    if (error instanceof EdApiError && error.code === "results_unreleased") {
      return { status: "unreleased", submittedAt };
    }
    throw error;
  }
  if (marking.userId !== userId) {
    throw new Error(`Ed returned a result for lesson ${lessonId} that does not belong to you.`);
  }
  // Ed's web client shows the attempt's override in place of the calculated mark.
  const grade = final.markOverride ?? marking.mark;
  if (grade === null || (final.markOverride === null && marking.unmarkedUserIds.includes(userId))) {
    return { status: "ungraded", submittedAt };
  }
  const max = marking.slideTotals.reduce((sum, total) => sum + total, 0);
  return { grade, max: max > 0 ? max : null, status: "graded", submittedAt };
}
