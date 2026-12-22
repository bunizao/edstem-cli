import { EdApiError, EdAuthExpiredError } from "./client.js";
import { EdInputError } from "./operations.js";

export type Budget = { maxChars?: number; maxTokens?: number };

// A byte-level tokenizer cannot emit more ordinary tokens than UTF-8 bytes.
// Conservative across vocabularies, without shipping a tokenizer in the Worker.
export function fits(value: unknown, budget: Budget) {
  if (!budget.maxChars && !budget.maxTokens) return true;
  const text = JSON.stringify(value);
  return (!budget.maxChars || text.length <= budget.maxChars)
    && (!budget.maxTokens || new TextEncoder().encode(text).length <= budget.maxTokens);
}

export function preview(id: number, text: string, limit: number) {
  let end = Math.min(text.length, limit);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return { id, markdown: text.slice(0, end), truncated: end < text.length };
}

type Entry = { id: number; markdown?: string; truncated?: boolean };
export async function batchRead(input: number[], budget: Budget, read: (id: number) => Promise<Entry>) {
  const ids = [...new Set(input)];
  const rows: Array<Entry | { id: number; error: string; status: number }> = [];
  function payload(count: number) {
    const selected = rows.slice(0, count);
    const items = selected.filter(row => !("error" in row));
    const errors = selected.filter(row => "error" in row);
    return { items, errors, meta: { requested: ids.length, succeeded: items.length, failed: errors.length,
      ...(count < ids.length && { stopReason: "budget_limit", remainingIds: ids.slice(count) }) } };
  }
  let next = 0;
  let ready = 0;
  let stopped = false;
  async function worker() {
    while (!stopped && next < ids.length) {
      const index = next++;
      const id = ids[index]!;
      try {
        rows[index] = await read(id);
      } catch (error) {
        if (!(error instanceof EdApiError) || error instanceof EdAuthExpiredError || error.kind === "base_url") {
          stopped = true;
          throw error;
        }
        rows[index] = { id, error: error.kind, status: error.statusCode };
      }
      // Only a contiguous prefix is safe to emit when workers finish out of order.
      while (rows[ready]) ready++;
      if ((budget.maxChars || budget.maxTokens) && !fits(payload(ready), budget)) stopped = true;
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
  for (let count = ready; count > 0; count--) {
    const page = payload(count);
    if (fits(page, budget)) return page;
  }
  const first = rows[0];
  if (first && "markdown" in first && typeof first.markdown === "string") {
    const original = first.markdown;
    const page = payload(1);
    let low = 0, high = original.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      Object.assign(first, preview(first.id, original, mid));
      if (fits(page, budget)) low = mid;
      else high = mid - 1;
    }
    Object.assign(first, preview(first.id, original, low), { truncated: true });
    if (fits(page, budget)) return page;
  }
  throw new EdInputError("First batch result exceeds the output budget. Increase it or request fewer IDs.", { code: "BUDGET_TOO_SMALL" });
}
