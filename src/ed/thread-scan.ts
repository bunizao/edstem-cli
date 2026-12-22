import type { EdClient } from "./client.js";
import { compileThreadFilter } from "./filter.js";
import type { Thread } from "./models.js";
import { EdInputError, passedSince, resolveCourseId, type ThreadListOptions } from "./operations.js";

export type ScanOptions = ThreadListOptions & { cursor?: string; fresh?: boolean; sinceInput?: string };

// Walk raw positions so a sparse match or a partial page never skips the remaining rows.
// Fresh pages avoid combining a cached first offset with live later offsets.
export async function scanThreads(
  client: EdClient,
  options: ScanOptions,
  pageFits?: (rows: readonly { thread: Thread }[]) => boolean,
) {
  const courseId = await resolveCourseId(client, options.courseId, { fresh: options.fresh });
  const scope = JSON.stringify([courseId, options.sort, options.query, options.sinceInput,
    options.category, options.subcategory, options.threadType, options.answered,
    options.unread, options.hasStaffAnswer]);
  let offset = options.offset ?? 0;
  let since = options.since;
  const sign = (position: string) => client.threadCursorTag(JSON.stringify([scope, position]));
  let anchor: number | undefined;
  const positions = new Map<number, number>();
  if (options.cursor) {
    const [rawOffset, cutoff, previous, tag] = options.cursor.split(".");
    const position = rawOffset + "." + cutoff + "." + previous;
    if (offset || !/^\d{1,16}\.(-?\d{1,16}|x)\.\d{1,16}\.[a-f0-9]{32}$/.test(options.cursor)
      || !Number.isSafeInteger(Number(rawOffset)) || tag !== await sign(position)) {
      throw new EdInputError("Invalid cursor. Reuse the same filters and course without offset.", { code: "INVALID_CURSOR" });
    }
    // Re-read the boundary. New posts inserted above it should not replay the last page.
    offset = Number(rawOffset) - 1;
    anchor = Number(previous);
    since = cutoff === "x" ? undefined : new Date(Number(cutoff));
  }
  const cursorAt = async (index: number) => {
    const previous = positions.get(index - 1);
    if (previous === undefined) throw new Error("Missing continuation boundary.");
    const position = index + "." + (since?.getTime() ?? "x") + "." + previous;
    return position + "." + await sign(position);
  };
  const matches = compileThreadFilter({ ...options, since });
  const rows: { thread: Thread; offset: number }[] = [];
  const seen = new Set<number>();
  const finish = (stopReason: "budget_limit" | "result_limit" | "scan_limit" | "end") => ({
    rows, cursorAt, offset, stopReason,
  });
  for (let page = 0; page < 10; page++) {
    const threads = await client.fetchThreads(courseId, { offset, limit: 100, sort: options.sort, fresh: true });
    let start = 0;
    if (anchor !== undefined) {
      const boundary = threads.findIndex(thread => thread.id === anchor);
      if (boundary < 0) throw new EdInputError("Cursor boundary moved or disappeared. Restart this scan.", { code: "INVALID_CURSOR" });
      start = boundary + 1;
      offset += start;
      anchor = undefined;
      for (let i = 0; i < start; i++) seen.add(threads[i]!.id);
    }
    for (let i = start; i < threads.length; i++) {
      const thread = threads[i]!;
      const index = offset++;
      positions.set(index, thread.id);
      if (seen.has(thread.id) || !matches(thread)) continue;
      seen.add(thread.id);
      rows.push({ thread, offset: index });
      if (rows.length >= options.limit) return finish("result_limit");
    }
    if (threads.length < 100 || (options.sort === "new" && passedSince(threads, since))) return finish("end");
    // The caller trims this prefix to the exact envelope budget and signs the first omitted row.
    if (pageFits && !pageFits(rows)) return finish("budget_limit");
  }
  return finish("scan_limit");
}
