import type { EdClient } from "../ed/client.js";
import type { Course, Lesson, Thread } from "../ed/models.js";
import { EdInputError, resolveCourse, type CourseReference } from "../ed/operations.js";

/**
 * Payloads for the MCP Apps widget. Each builder returns what the widget renders
 * (view) plus a short text for the model and for hosts without MCP Apps.
 * Interpretation stays with the model; these only shape Ed data.
 */

const DAY_MS = 86_400_000;
const EXCERPT_LENGTH = 180;
const PAGE_SIZE = 100;
const CATCHUP_TEXT_ANNOUNCEMENT_LIMIT = 20;
const CATCHUP_TEXT_THREAD_LIMIT = 40;
/** Hard cap on Ed requests for one widget (1000 threads). */
const THREAD_PAGE_CAP = 10;
/** Parallel batch size for speculative page fetching past page 1. */
const THREAD_SPECULATIVE_BATCH = 3;

export interface WidgetResult {
  view: Record<string, unknown>;
  text: string;
}

export async function buildForumCatchup(
  client: EdClient,
  courseReference: CourseReference,
  days: number
): Promise<WidgetResult> {
  const course = await resolveCourse(client, courseReference);
  const since = Date.now() - days * DAY_MS;
  const fetched = await fetchThreadsSince(client, course.id, since);

  const announcements: Array<{
    createdAt: string;
    id: number;
    number: number;
    seen: boolean;
    title: string;
  }> = [];
  const threads: Array<{
    answered: boolean;
    category: string;
    createdAt: string;
    excerpt: string;
    id: number;
    newReplies: number;
    number: number;
    replies: number;
    seen: boolean;
    sub: string;
    title: string;
    type: string;
  }> = [];
  const unreadAnnouncements: typeof announcements = [];
  const fresh: typeof threads = [];

  for (let i = 0; i < fetched.length; i += 1) {
    const thread = fetched[i]!;
    if (!(Date.parse(thread.createdAt) >= since)) continue;
    if (isAnnouncement(thread)) {
      const entry = {
        createdAt: thread.createdAt,
        id: thread.id,
        number: thread.number,
        seen: thread.isSeen,
        title: thread.title,
      };
      announcements.push(entry);
      if (!entry.seen) unreadAnnouncements.push(entry);
    } else {
      const entry = {
        answered: thread.isAnswered,
        category: thread.category,
        createdAt: thread.createdAt,
        excerpt: excerpt(thread.document),
        id: thread.id,
        newReplies: thread.metrics.newReplyCount,
        number: thread.number,
        replies: thread.metrics.replyCount,
        seen: thread.isSeen,
        sub: thread.subcategory,
        title: thread.title,
        type: thread.type,
      };
      threads.push(entry);
      if (!entry.seen || entry.newReplies > 0) fresh.push(entry);
    }
  }

  const label = courseLabel(course);
  const shownAnnouncements = unreadAnnouncements.slice(0, CATCHUP_TEXT_ANNOUNCEMENT_LIMIT);
  const shownFresh = fresh.slice(0, CATCHUP_TEXT_THREAD_LIMIT);
  const lines = [
    `${label}: ${fresh.length} of ${threads.length} threads from the last ${days} days are new or have new replies; ` +
      `${unreadAnnouncements.length} unread announcements.`,
    ...shownAnnouncements.map((item) => `- announcement #${item.number} ${item.title}`),
    ...(unreadAnnouncements.length > shownAnnouncements.length
      ? [`- ...and ${unreadAnnouncements.length - shownAnnouncements.length} more unread announcements.`]
      : []),
    ...shownFresh.map((thread) =>
      `- #${thread.number} ${thread.title} (${thread.seen ? `+${thread.newReplies} replies` : "new"}` +
      `${thread.type === "question" && !thread.answered ? ", unanswered" : ""})`
    ),
    ...(fresh.length > shownFresh.length
      ? [`- ...and ${fresh.length - shownFresh.length} more threads (use list_threads or search_threads to inspect).`]
      : []),
  ];
  return {
    view: { announcements, course: label, courseId: course.id, days, kind: "forum_catchup", threads },
    text: lines.join("\n"),
  };
}

export async function buildThreadActivity(
  client: EdClient,
  courseReference: CourseReference,
  weeks: number
): Promise<WidgetResult> {
  const course = await resolveCourse(client, courseReference);
  const since = Date.now() - weeks * 7 * DAY_MS;
  const fetched = await fetchThreadsSince(client, course.id, since);

  // Announcements and pinned threads are staff broadcasts, not what students ask about.
  const rows: Array<{
    category: string;
    createdAt: string;
    number: number;
    replies: number;
    sub: string;
    title: string;
  }> = [];
  const byWeek = new Map<string, Map<string, number>>();

  for (let i = 0; i < fetched.length; i += 1) {
    const thread = fetched[i]!;
    if (thread.isPinned || isAnnouncement(thread) || !(Date.parse(thread.createdAt) >= since)) {
      continue;
    }
    const row = {
      category: thread.category,
      createdAt: thread.createdAt,
      number: thread.number,
      replies: thread.metrics.replyCount,
      sub: thread.subcategory,
      title: thread.title,
    };
    rows.push(row);
    // The widget buckets by the viewer's own week; the model gets UTC weeks, which is close enough to talk about.
    const week = utcMonday(row.createdAt);
    let counts = byWeek.get(week);
    if (!counts) {
      counts = new Map<string, number>();
      byWeek.set(week, counts);
    }
    counts.set(row.category, (counts.get(row.category) ?? 0) + 1);
  }

  const label = courseLabel(course);
  const lines = [
    `${label}: ${rows.length} threads in the last ${weeks} weeks, announcements and pinned threads excluded.`,
    ...[...byWeek.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([week, counts]) =>
        `- week of ${week}: ` +
        [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => `${name || "Uncategorised"} ${count}`).join(", ")
      ),
  ];
  return {
    view: { course: label, courseId: course.id, kind: "thread_activity", threads: rows, weeks },
    text: lines.join("\n"),
  };
}

export async function buildLessonProgress(
  client: EdClient,
  courseReference: CourseReference
): Promise<WidgetResult> {
  const course = await resolveCourse(client, courseReference);
  const { lessons, modules } = await client.fetchLessons(course.id);
  const now = Date.now();

  // Group visible lessons by module in O(L) instead of O(M * L).
  const lessonsByModule = new Map<number, Lesson[]>();
  for (let i = 0; i < lessons.length; i += 1) {
    const lesson = lessons[i]!;
    if (lesson.isHidden) continue;
    let bucket = lessonsByModule.get(lesson.moduleId);
    if (!bucket) {
      bucket = [];
      lessonsByModule.set(lesson.moduleId, bucket);
    }
    bucket.push(lesson);
  }

  const released: Array<{
    completed: number;
    name: string;
    openedAt: string | null;
    total: number;
    unfinished: Array<{ id: number; status: string; title: string }>;
  }> = [];
  const unreleased: typeof released = [];

  for (let i = 0; i < modules.length; i += 1) {
    const mod = modules[i]!;
    const inModule = lessonsByModule.get(mod.id);
    if (!inModule || inModule.length === 0) continue;

    let completed = 0;
    let minOpened = Infinity;
    const unfinished: Array<{ id: number; status: string; title: string }> = [];

    for (let j = 0; j < inModule.length; j += 1) {
      const lesson = inModule[j]!;
      if (isCompleted(lesson)) {
        completed += 1;
      } else {
        unfinished.push({ id: lesson.id, status: lesson.status, title: lesson.title });
      }
      if (lesson.availableAt) {
        const opened = Date.parse(lesson.availableAt);
        if (Number.isFinite(opened) && opened <= now && opened < minOpened) {
          minOpened = opened;
        }
      }
    }

    const openedAt = minOpened < Infinity ? new Date(minOpened).toISOString() : null;
    const row = {
      completed,
      name: mod.name,
      // Ed lessons have no due dates; a module counts as released once its first lesson opens.
      openedAt,
      total: inModule.length,
      unfinished,
    };
    if (openedAt) released.push(row);
    else unreleased.push(row);
  }

  released.sort((left, right) => String(left.openedAt).localeCompare(String(right.openedAt)));
  const ordered = [...released, ...unreleased];

  const label = courseLabel(course);
  const behind = released.slice(0, -1).reduce((sum, row) => sum + row.total - row.completed, 0);
  const text = ordered.length === 0
    ? `${label} has no Ed lessons; its material is probably in another system.`
    : [
      `${label}: ${behind} unfinished lessons in released modules before the latest one. ` +
        `${unreleased.length} modules are not released yet.`,
      ...released.map((row) =>
        `- ${row.name}: ${row.completed}/${row.total} completed` +
        (row.unfinished.length ? `; left: ${row.unfinished.map((lesson) => lesson.title).join("; ")}` : "")
      ),
    ].join("\n");
  return {
    view: { course: label, courseId: course.id, kind: "lesson_progress", modules: ordered },
    text,
  };
}

export interface GuideInput {
  lessonId: number;
  quiz: { answer: number; options: string[]; question: string; section: number; why: string }[];
  sections: { points: string[]; title: string }[];
}

/**
 * The model writes the guide and its practice questions from the lesson it read.
 * Ed's own quiz questions are never answered here: Ed marks them, so they stay the
 * student's to do, and the widget only says how many there are.
 */
export async function buildLessonGuide(client: EdClient, input: GuideInput): Promise<WidgetResult> {
  for (const [index, item] of input.quiz.entries()) {
    if (item.answer >= item.options.length) {
      throw new EdInputError(`quiz[${index}].answer must index one of its ${item.options.length} options.`);
    }
    if (item.section >= input.sections.length) {
      throw new EdInputError(`quiz[${index}].section must index one of the ${input.sections.length} sections.`);
    }
  }
  const lesson = await client.fetchLesson(input.lessonId);
  const edQuizSlides = lesson.slides.filter((slide) => slide.type.toLowerCase() === "quiz").length;
  return {
    view: {
      edQuizSlides,
      kind: "lesson_guide",
      lesson: { id: lesson.id, module: lesson.moduleName, title: lesson.title },
      quiz: input.quiz,
      sections: input.sections,
    },
    text: `Showing a ${input.sections.length}-section guide to "${lesson.title}" with ` +
      `${input.quiz.length} practice questions. The student steps through it and answers in the widget; ` +
      `wait for them to ask before explaining further.`,
  };
}

/**
 * Pages newest-first until a page ends before the cutoff; pinned threads never end the walk.
 * Uses speculative parallel batches past page 1 to cut multi-page widget latency 3x.
 */
async function fetchThreadsSince(
  client: EdClient,
  courseId: number,
  since: number
): Promise<Thread[]> {
  const fetchPage = async (offset: number, fresh = false): Promise<{ fromCache: boolean; threads: Thread[] }> => {
    if (typeof client.fetchThreadsPageWithMeta === "function") {
      return client.fetchThreadsPageWithMeta(courseId, {
        ...(fresh ? { fresh: true } : {}),
        limit: PAGE_SIZE,
        offset,
        sort: "new",
      });
    }
    return {
      fromCache: false,
      threads: await client.fetchThreads(courseId, {
        ...(fresh ? { fresh: true } : {}),
        limit: PAGE_SIZE,
        offset,
        sort: "new",
      }),
    };
  };

  const first = await fetchPage(0);
  if (reachedCutoff(first.threads, since)) {
    return first.threads;
  }

  const seenIds = new Set<number>();
  const threads: Thread[] = [];
  const appendUnique = (batch: Thread[]): void => {
    for (const thread of batch) {
      if (!seenIds.has(thread.id)) {
        seenIds.add(thread.id);
        threads.push(thread);
      }
    }
  };
  const pageSlices: Array<{ fromCache: boolean; offset: number; threads: Thread[] }> = [
    { fromCache: first.fromCache, offset: 0, threads: first.threads },
  ];
  appendUnique(first.threads);

  let forceFresh = !first.fromCache;
  let cachedRefreshed = false;
  const refreshEarlierCached = async (): Promise<boolean> => {
    forceFresh = true;
    if (cachedRefreshed) return false;
    const cachedIndices: number[] = [];
    for (let i = 0; i < pageSlices.length; i += 1) {
      if (pageSlices[i]!.fromCache) cachedIndices.push(i);
    }
    if (cachedIndices.length === 0) return false;
    cachedRefreshed = true;
    const refreshed = await Promise.all(
      cachedIndices.map((i) => fetchPage(pageSlices[i]!.offset, true))
    );
    let cutoffOnCached = false;
    for (let i = 0; i < cachedIndices.length; i += 1) {
      const sliceIdx = cachedIndices[i]!;
      const fresh = refreshed[i]!;
      pageSlices[sliceIdx] = {
        fromCache: false,
        offset: pageSlices[sliceIdx]!.offset,
        threads: fresh.threads,
      };
      if (reachedCutoff(fresh.threads, since)) {
        cutoffOnCached = true;
      }
    }
    seenIds.clear();
    threads.length = 0;
    for (const slice of pageSlices) {
      appendUnique(slice.threads);
    }
    return cutoffOnCached;
  };

  for (let page = 1; page < THREAD_PAGE_CAP; page += THREAD_SPECULATIVE_BATCH) {
    const batchCount = Math.min(THREAD_SPECULATIVE_BATCH, THREAD_PAGE_CAP - page);
    const outcomes = await Promise.allSettled(
      Array.from({ length: batchCount }, (_, idx) => fetchPage((page + idx) * PAGE_SIZE, forceFresh))
    );
    const batchHasLive = outcomes.some(
      (outcome) => outcome.status === "fulfilled" && !outcome.value.fromCache
    );
    if (batchHasLive) {
      if (await refreshEarlierCached()) {
        return threads;
      }
    }
    for (let idx = 0; idx < outcomes.length; idx += 1) {
      const outcome = outcomes[idx]!;
      if (outcome.status === "rejected") {
        throw outcome.reason;
      }
      const pageOffset = (page + idx) * PAGE_SIZE;
      let { fromCache, threads: batch } = outcome.value;
      if (forceFresh && fromCache) {
        const refreshedPage = await fetchPage(pageOffset, true);
        fromCache = refreshedPage.fromCache;
        batch = refreshedPage.threads;
      }
      if (!fromCache && (await refreshEarlierCached())) {
        return threads;
      }
      pageSlices.push({
        fromCache,
        offset: pageOffset,
        threads: batch,
      });
      appendUnique(batch);
      if (reachedCutoff(batch, since)) {
        return threads;
      }
    }
  }
  return threads;
}

function reachedCutoff(batch: Thread[], since: number): boolean {
  if (batch.length < PAGE_SIZE) return true;
  for (let i = batch.length - 1; i >= 0; i -= 1) {
    const thread = batch[i]!;
    if (!thread.isPinned) {
      return Date.parse(thread.createdAt) < since;
    }
  }
  return false;
}

function isAnnouncement(thread: Thread): boolean {
  return thread.type.toLowerCase() === "announcement";
}

function isCompleted(lesson: Lesson): boolean {
  return lesson.status.toLowerCase() === "completed";
}

function excerpt(document: string): string {
  const text = document.replace(/\s+/g, " ").trim();
  return text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH - 1).trimEnd()}…` : text;
}

/** Ed's code often carries the teaching period ("CODE 2026 S2"); the leading token is what people say. */
function courseLabel(course: Course): string {
  return course.code.trim().split(/\s+/u)[0] || course.name || String(course.id);
}

function utcMonday(iso: string): string {
  const date = new Date(iso);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}
