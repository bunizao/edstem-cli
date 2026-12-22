// Rows to a Markdown report: per version, per family and per question, with 95% intervals.
import type { Family } from "./scenarios.ts";

export interface Row {
  arm: string; id: string; family: Family; trial: number; pass: boolean; answer: string | null; reply: string;
  calls: { tool: string; input: unknown; failed: boolean; chars: number; text?: string }[];
  input: number; output: number; cost: number; ms: number; error?: string;
}
export interface Weight { arm: string; tools: number; params: number; chars: number }

const mean = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
const percent = (value: number): string => `${Math.round(value * 100)}%`;
const table = (head: string[], rows: string[][]): string => [head, head.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n");

/** Wilson's 95% interval, which stays honest at 0 of n and n of n. */
export function interval(passes: number, runs: number): [number, number] {
  if (runs === 0) return [0, 1];
  const z = 1.96;
  const p = passes / runs;
  const centre = (p + (z * z) / (2 * runs)) / (1 + (z * z) / runs);
  const half = (z * Math.sqrt((p * (1 - p)) / runs + (z * z) / (4 * runs * runs))) / (1 + (z * z) / runs);
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/** Difference in pass rate over the questions both versions answered, each question counted alike. */
export function difference(rows: Row[], base: string, arm: string): { delta: number; margin: number } | null {
  const rate = (name: string, id: string) => {
    const cell = rows.filter((row) => row.arm === name && row.id === id);
    return cell.length ? { n: cell.length, p: mean(cell.map((row) => Number(row.pass))) } : null;
  };
  const pairs = [...new Set(rows.map((row) => row.id))].map((id) => [rate(base, id), rate(arm, id)] as const).filter((pair) => pair[0] && pair[1]);
  if (pairs.length === 0) return null;
  // A cell at 0 or 1 still has uncertainty: add one pass and one failure for the variance only.
  const variance = (cell: { n: number; p: number }): number => { const p = (cell.p * cell.n + 1) / (cell.n + 2); return (p * (1 - p)) / cell.n; };
  return {
    delta: mean(pairs.map(([a, b]) => b!.p - a!.p)),
    margin: 1.96 * Math.sqrt(pairs.reduce((sum, [a, b]) => sum + variance(a!) + variance(b!), 0)) / pairs.length,
  };
}

export function report(all: Row[], weights: Weight[], arms: { name: string; commit: string }[], run?: { model: string; preload: boolean }): string {
  const rows = all.filter((row) => !row.error);
  const names = arms.map((arm) => arm.name);
  const of = (arm: string, test: (row: Row) => boolean = () => true): Row[] => rows.filter((row) => row.arm === arm && test(row));
  const score = (cell: Row[]): string => {
    const passes = cell.filter((row) => row.pass).length;
    const [low, high] = interval(passes, cell.length);
    return cell.length ? `${passes}/${cell.length}, ${percent(passes / cell.length)} (${Math.round(low * 100)} to ${Math.round(high * 100)})` : "none";
  };
  const text = ["## Tool list", "", table(["Version", "Commit", "Tools", "Parameters", "Characters"], weights.map((weight, i) => [weight.arm, arms[i]!.commit.slice(0, 7), String(weight.tools), String(weight.params), weight.chars.toLocaleString("en")]))];
  if (rows.length === 0) return `${text.join("\n")}\n`;

  text.push("", `## Answers (${run?.model}, tools ${run?.preload ? "all loaded at the start" : "looked up first, as in Claude Code"})`, "",
    table(["Version", "Right answers (95% interval)", "Against the first", "Input tokens", "Tool calls", "Failed calls", "Seconds", "Cost a run"], names.map((name, i) => {
      const cell = of(name);
      const against = i ? difference(rows, names[0]!, name) : null;
      return [name, score(cell), against ? `${against.delta >= 0 ? "+" : ""}${Math.round(against.delta * 100)} ± ${Math.round(against.margin * 100)} points` : "",
        Math.round(mean(cell.map((row) => row.input))).toLocaleString("en"), mean(cell.map((row) => row.calls.length)).toFixed(1),
        mean(cell.map((row) => row.calls.filter((call) => call.failed).length)).toFixed(2), String(Math.round(mean(cell.map((row) => row.ms)) / 1000)), `$${mean(cell.map((row) => row.cost)).toFixed(4)}`];
    })));
  const families = [...new Set(rows.map((row) => row.family))];
  text.push("", "## By family", "", table(["Family", ...names], families.map((family) => [family, ...names.map((name) => score(of(name, (row) => row.family === family)))])));
  text.push("", "## By question", "", table(["Question", ...names], [...new Set(rows.map((row) => row.id))].map((id) => [id, ...names.map((name) => {
    const cell = of(name, (row) => row.id === id);
    return `${cell.filter((row) => row.pass).length}/${cell.length}, ${Math.round(mean(cell.map((row) => row.input)) / 1000)}k`;
  })])));
  const errors = all.length - rows.length;
  if (errors) text.push("", `${errors} runs stopped for a reason outside the server and are not counted.`);
  return `${text.join("\n")}\n`;
}
