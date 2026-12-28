// Rows to a Markdown report. The sample is the questions, not the runs: asking one question eight
// times says a lot about that question and nothing about the next one.
import { names, QUESTIONS, right, type Verdict } from "./grade.ts";

export interface Row {
  arm: string; id: string; trial: number; reply: string; verdict?: Verdict;
  calls: { tool: string; input: unknown; failed: boolean; chars: number; text?: string }[];
  input: number; output: number; cost: number; judge: number; ms: number; error?: string;
}
export interface Weight { arm: string; tools: number; params: number; chars: number }

const mean = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
const percent = (value: number): string => `${Math.round(value * 100)}%`;
const table = (head: string[], rows: string[][]): string => [head, head.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n");
const passed = (row: Row): number => Number(row.verdict !== undefined && right(row.verdict));

/** Mean over questions with a 95% margin from how much the questions differ from each other. */
export function spread(values: number[]): { mean: number; margin: number } {
  const n = values.length;
  if (n < 2) return { margin: 1, mean: mean(values) };
  const centre = mean(values);
  const t = 1.96 + 2.37 / (n - 1) + 2.8 / (n - 1) ** 2;
  const margin = t * Math.sqrt(values.reduce((sum, value) => sum + (value - centre) ** 2, 0) / (n - 1) / n);
  // Seeing no difference in n questions still allows one in up to 3/n of all questions.
  return { margin: Math.min(1, Math.max(margin, 3 / n)), mean: centre };
}

/** Each question's rate of right answers in one version. */
function rates(rows: Row[], arm: string, value: (row: Row) => number = passed): Map<string, number> {
  const cells = new Map<string, number[]>();
  for (const row of rows) if (row.arm === arm) cells.set(row.id, [...(cells.get(row.id) ?? []), value(row)]);
  return new Map([...cells].map(([id, values]) => [id, mean(values)]));
}

/** Second version minus the first, over the questions both answered. */
export function difference(rows: Row[], base: string, arm: string): { mean: number; margin: number; better: number; worse: number } | null {
  const [left, right] = [rates(rows, base), rates(rows, arm)];
  const deltas = [...left].filter(([id]) => right.has(id)).map(([id, rate]) => right.get(id)! - rate);
  if (deltas.length === 0) return null;
  return { ...spread(deltas), better: deltas.filter((delta) => delta > 0).length, worse: deltas.filter((delta) => delta < 0).length };
}

export function report(all: Row[], weights: Weight[], arms: { name: string; commit: string }[], run?: { judge: string; model: string; preload: boolean }): string {
  const rows = all.filter((row) => !row.error);
  const versions = arms.map((arm) => arm.name);
  const text = ["## Tool list", "", table(["Version", "Commit", "Tools", "Parameters", "Characters"], weights.map((weight, i) => [weight.arm, arms[i]!.commit.slice(0, 7), String(weight.tools), String(weight.params), weight.chars.toLocaleString("en")]))];
  if (rows.length === 0) return `${text.join("\n")}\n`;

  const question = new Map(QUESTIONS.map((entry) => [entry.id, entry]));
  const asked = new Set(rows.map((row) => row.id)).size;
  const points = (value: number): string => `${value >= 0 ? "+" : ""}${Math.round(value * 100)}`;
  text.push("", `## Answers (${asked} questions, ${run?.model}, tools ${run?.preload ? "all loaded at the start" : "looked up first, as in Claude Code"}, graded by ${run?.judge})`, "",
    table(["Version", "Right", "Against the first", "Questions better, worse", "Points stated", "Says something false", "Names the thread", "Answer first", "Words"], versions.map((name, i) => {
      const cell = rows.filter((row) => row.arm === name);
      const own = spread([...rates(rows, name).values()]);
      const against = i ? difference(rows, versions[0]!, name) : null;
      const found = cell.filter((row) => question.get(row.id)?.threads.length);
      return [name, `${percent(own.mean)} ± ${Math.round(own.margin * 100)}`, against ? `${points(against.mean)} ± ${Math.round(against.margin * 100)}` : "", against ? `${against.better}, ${against.worse}` : "",
        percent(mean(cell.flatMap((row) => row.verdict?.points.map((point) => Number(point === "stated")) ?? []))), percent(mean(cell.map((row) => Number((row.verdict?.false.length ?? 0) > 0)))),
        percent(mean(found.map((row) => Number(names(question.get(row.id)!, row.reply))))), percent(mean(cell.map((row) => Number(row.verdict?.direct)))), String(Math.round(mean(cell.map((row) => row.reply.split(/\s+/).length))))];
    })),
    "", "Right: every expected point is stated and nothing in the reply is false. ± is a 95% margin over questions; a difference smaller than it is noise.");
  text.push("", "## Cost of an answer", "", table(["Version", "Input tokens", "Tool calls", "Failed calls", "Seconds", "Cost", "Cost of grading"], versions.map((name) => {
    const cell = rows.filter((row) => row.arm === name);
    const average = (value: (row: Row) => number): number => mean(cell.map(value));
    return [name, Math.round(average((row) => row.input)).toLocaleString("en"), average((row) => row.calls.length).toFixed(1), average((row) => row.calls.filter((call) => call.failed).length).toFixed(2),
      String(Math.round(average((row) => row.ms) / 1000)), `$${average((row) => row.cost).toFixed(4)}`, `$${average((row) => row.judge).toFixed(4)}`];
  })));
  const byArm = versions.map((name) => rates(rows, name));
  const ids = QUESTIONS.map((entry) => entry.id).filter((id) => byArm.some((arm) => arm.has(id)));
  const same = ids.filter((id) => new Set(byArm.map((arm) => arm.get(id))).size === 1);
  text.push("", "## Questions on which the versions differ", "", table(["Question", ...versions], ids.filter((id) => !same.includes(id)).map((id) => [id, ...byArm.map((arm) => arm.has(id) ? percent(arm.get(id)!) : "")])),
    "", `The same in every version: ${same.filter((id) => byArm[0]!.get(id) === 1).length} always right, ${same.filter((id) => byArm[0]!.get(id) === 0).length} never right (${same.filter((id) => byArm[0]!.get(id) === 0).join(", ") || "none"}).`);
  const errors = all.length - rows.length;
  if (errors) text.push("", `${errors} runs stopped for a reason outside the server and are not counted.`);
  return `${text.join("\n")}\n`;
}
