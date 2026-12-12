import type { EdClient } from "./client.js";
import { compileThreadFilter } from "./filter.js";
import type { Thread } from "./models.js";
import { EdInputError, passedSince, resolveCourseId, type ThreadListOptions } from "./operations.js";

export type ScanOptions = ThreadListOptions & { cursor?: string; sinceInput?: string };

// Walk raw positions so a sparse match or a partial page never skips the remaining rows.
// Fresh pages avoid combining a cached first offset with live later offsets.
export async function scanThreads(client: EdClient, options: ScanOptions) {
  const courseId = await resolveCourseId(client, options.courseId);
  const scope = JSON.stringify([courseId, options.sort, options.query, options.sinceInput,
    options.category, options.subcategory, options.threadType, options.answered,
    options.unread, options.hasStaffAnswer]);
  let offset = options.offset ?? 0;
  let since = options.since;
  const sign = (position: string) => client.threadCursorTag(JSON.stringify([scope, position]));
  if (options.cursor) {
    const [rawOffset, cutoff, tag] = options.cursor.split(".");
    const position = rawOffset + "." + cutoff;
    if (offset || !/^\d{1,16}\.(-?\d{1,16}|x)\.[a-f0-9]{32}$/.test(options.cursor)
      || !Number.isSafeInteger(Number(rawOffset)) || tag !== await sign(position)) {
      throw new EdInputError("Invalid cursor. Reuse the same filters and course without offset.");
    }
    offset = Number(rawOffset);
    since = cutoff === "x" ? undefined : new Date(Number(cutoff));
  }
  const cursorAt = async (index: number) => {
    const position = index + "." + (since?.getTime() ?? "x");
    return position + "." + await sign(position);
  };
  const matches = compileThreadFilter({ ...options, since });
  const rows: { thread: Thread; offset: number }[] = [];
  const seen = new Set<number>();
  const finish = (stopReason: "result_limit" | "scan_limit" | "end") => ({
    rows, cursorAt, offset, stopReason,
  });
  for (let page = 0; page < 10; page++) {
    const threads = await client.fetchThreads(courseId, { offset, limit: 100, sort: options.sort, fresh: true });
    for (const thread of threads) {
      const index = offset++;
      if (seen.has(thread.id) || !matches(thread)) continue;
      seen.add(thread.id);
      rows.push({ thread, offset: index });
      if (rows.length >= options.limit) return finish("result_limit");
    }
    if (threads.length < 100 || (options.sort === "new" && passedSince(threads, since))) return finish("end");
  }
  return finish("scan_limit");
}
