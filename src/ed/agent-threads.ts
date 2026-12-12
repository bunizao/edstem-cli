import type { EdClient } from "./client.js";
import { listThreads, type ThreadListOptions } from "./operations.js";
import { projectThreadSummary } from "./projections.js";

export const summaryFields = [
  "id", "number", "title", "type", "category", "courseId", "subcategory",
  "createdAt", "updatedAt", "metrics", "flags",
] as const;

export async function threadResults(client: EdClient, options: ThreadListOptions & {
  fields?: readonly string[];
  includeMeta?: boolean;
}) {
  let capped = false;
  const threads = await listThreads(client, { ...options, onIncomplete: () => { capped = true; } });
  const items = threads.map(thread => {
    const summary = projectThreadSummary(thread);
    if (!options.fields) return summary;
    return Object.fromEntries(options.fields.filter(key => Object.hasOwn(summary, key)).map(key => [key, summary[key]]));
  });
  if (!options.includeMeta) return items;
  // A full page doesn't prove there is another match. Don't invent a next offset
  // from the number returned, since filters apply after the raw stream offset.
  const stopReason = capped ? "scan_limit" : items.length >= options.limit ? "result_limit" : "end";
  return { items, meta: { returned: items.length, complete: stopReason === "end", stopReason } };
}
