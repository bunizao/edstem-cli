import type { Thread } from "./models.js";

const RELATIVE_SINCE = /^(\d+)\s*([dhw])$/i;
const RELATIVE_UNIT_MS: Record<string, number> = {
  d: 86_400_000,
  h: 3_600_000,
  w: 604_800_000,
};

export interface ThreadFilterOptions {
  answered?: boolean;
  hasStaffAnswer?: boolean;
  unread?: boolean;
  category?: string;
  query?: string;
  since?: Date;
  subcategory?: string;
  threadType?: string;
}

export interface RawThreadFilter {
  matchesRaw: (raw: Record<string, unknown>) => boolean;
  sinceMs?: number;
}

/**
 * Compile filter predicates once so multi-page scans avoid re-normalizing
 * category/subcategory/type/query words and avoid title+document concatenation.
 */
export function compileThreadFilter(
  options: ThreadFilterOptions = {}
): (thread: Thread) => boolean {
  const answered = options.answered;
  const unread = Boolean(options.unread);
  const category = normalizeFilter(options.category);
  const subcategory = normalizeFilter(options.subcategory);
  const threadType = normalizeFilter(options.threadType);
  const words = queryWords(options.query);
  const wordCount = words.length;
  const since = options.since?.getTime();

  if (
    options.hasStaffAnswer === undefined &&
    answered === undefined &&
    !unread &&
    category === undefined &&
    subcategory === undefined &&
    threadType === undefined &&
    wordCount === 0 &&
    since === undefined
  ) {
    return () => true;
  }

  return (thread: Thread): boolean => {
    if (options.hasStaffAnswer !== undefined && thread.isStaffAnswered !== options.hasStaffAnswer) return false;
    if (unread && thread.isSeen) {
      return false;
    }
    if (answered !== undefined && thread.isAnswered !== answered) {
      return false;
    }
    if (category !== undefined && normalizeFilter(thread.category) !== category) {
      return false;
    }
    if (subcategory !== undefined && normalizeFilter(thread.subcategory) !== subcategory) {
      return false;
    }
    if (threadType !== undefined && normalizeFilter(thread.type) !== threadType) {
      return false;
    }
    if (since !== undefined) {
      const created = createdAt(thread);
      if (created === undefined || created < since) {
        return false;
      }
    }
    if (wordCount > 0 && !matchesQueryStrings(thread.title, thread.document, words)) {
      return false;
    }
    return true;
  };
}

/**
 * Compile a filter that runs directly on raw Ed API snake_case JSON records BEFORE
 * constructing full Thread objects, avoiding 95-99% of object allocations on sparse searches.
 */
export function compileRawThreadFilter(options: ThreadFilterOptions = {}): RawThreadFilter {
  const answered = options.answered;
  const unread = Boolean(options.unread);
  const category = normalizeFilter(options.category);
  const subcategory = normalizeFilter(options.subcategory);
  const threadType = normalizeFilter(options.threadType);
  const words = queryWords(options.query);
  const wordCount = words.length;
  const sinceMs = options.since?.getTime();

  if (
    options.hasStaffAnswer === undefined &&
    answered === undefined &&
    !unread &&
    category === undefined &&
    subcategory === undefined &&
    threadType === undefined &&
    wordCount === 0 &&
    sinceMs === undefined
  ) {
    return { matchesRaw: () => true, sinceMs };
  }

  return {
    sinceMs,
    matchesRaw: (raw: Record<string, unknown>): boolean => {
      // Ed omits read state on some payloads; only an explicit false means unseen.
      if (options.hasStaffAnswer !== undefined && raw.is_staff_answered !== options.hasStaffAnswer) return false;
      if (unread && raw.is_seen !== false) {
        return false;
      }
      if (answered !== undefined && Boolean(raw.is_answered) !== answered) {
        return false;
      }
      if (category !== undefined && normalizeFilter(typeof raw.category === "string" ? raw.category : undefined) !== category) {
        return false;
      }
      if (subcategory !== undefined && normalizeFilter(typeof raw.subcategory === "string" ? raw.subcategory : undefined) !== subcategory) {
        return false;
      }
      if (threadType !== undefined && normalizeFilter(typeof raw.type === "string" ? raw.type : undefined) !== threadType) {
        return false;
      }
      if (sinceMs !== undefined) {
        const createdRaw = typeof raw.created_at === "string" ? raw.created_at : "";
        if (!createdRaw) return false;
        const created = Date.parse(createdRaw);
        if (Number.isNaN(created) || created < sinceMs) {
          return false;
        }
      }
      if (wordCount > 0) {
        const title = typeof raw.title === "string" ? raw.title : "";
        const doc = typeof raw.document === "string" ? raw.document : "";
        if (!matchesQueryStrings(title, doc, words)) {
          return false;
        }
      }
      return true;
    },
  };
}

export function filterThreads(
  threads: Thread[],
  options: ThreadFilterOptions = {}
): Thread[] {
  if (threads.length === 0) return [];
  const predicate = compileThreadFilter(options);
  return threads.filter(predicate);
}

/** True when the options narrow the list, so one Ed page may not hold enough matches. */
export function hasThreadFilters(options: ThreadFilterOptions): boolean {
  return options.hasStaffAnswer !== undefined || Boolean(options.unread) || options.answered !== undefined ||
    options.since !== undefined ||
    Boolean(normalizeFilter(options.category)) ||
    Boolean(normalizeFilter(options.subcategory)) ||
    Boolean(normalizeFilter(options.threadType)) ||
    queryWords(options.query).length > 0;
}

/** Parse an ISO date, an ISO datetime, or a relative offset such as 7d, 12h, or 2w. */
export function parseSince(value: string, now = new Date()): Date {
  const normalized = value.trim();
  const relative = RELATIVE_SINCE.exec(normalized);
  if (relative) {
    const unit = RELATIVE_UNIT_MS[(relative[2] ?? "").toLowerCase()] ?? 0;
    return new Date(now.getTime() - Number(relative[1]) * unit);
  }

  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(
      `Invalid time value ${JSON.stringify(value)}. Use an ISO date such as 2026-09-01, ` +
      "an ISO datetime such as 2026-09-01T10:00:00Z, or a relative offset such as 7d, 12h, or 2w."
    );
  }
  return parsed;
}

/** True when the thread has a known creation time that falls before the cutoff. */
export function isThreadOlderThan(thread: Thread, since: Date): boolean {
  const created = createdAt(thread);
  return created !== undefined && created < since.getTime();
}

/**
 * Since query words contain no whitespace, a word matches `${title}\n${document}`
 * iff it matches `title` or `document`. Uses `.toLowerCase()` substring matching so
 * Unicode case folding (e.g. `STRAẞE` <-> `straße`) matches base JS semantics,
 * lazily lowering `document` only when a query word is absent from `title`.
 */
function matchesQueryStrings(title: string, doc: string, words: string[]): boolean {
  const titleLower = title ? title.toLowerCase() : "";
  let docLower: string | undefined;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (titleLower && titleLower.includes(word)) {
      continue;
    }
    if (docLower === undefined) {
      docLower = doc ? doc.toLowerCase() : "";
    }
    if (!docLower || !docLower.includes(word)) {
      return false;
    }
  }
  return true;
}

function queryWords(query: string | undefined): string[] {
  if (!query) return [];
  const trimmed = query.trim();
  if (!trimmed) return [];
  return trimmed.toLowerCase().split(/\s+/);
}

function createdAt(thread: Thread): number | undefined {
  if (!thread.createdAt) return undefined;
  const created = Date.parse(thread.createdAt);
  return Number.isNaN(created) ? undefined : created;
}

function normalizeFilter(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized || undefined;
}
