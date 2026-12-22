// Compares versions of the Ed MCP server on the same questions. See README.md.
//
//   node evals/run.ts --arm main=origin/main --arm mine=HEAD --weigh     free: size of each tool list
//   node evals/run.ts --arm main=origin/main --arm mine=HEAD             asks Claude Haiku, up to --max-usd
import { build } from "esbuild";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { report, type Row, type Weight } from "./report.ts";
import { closingLine, promptFor, SCENARIOS, type Scenario } from "./scenarios.ts";
import type { View } from "./server.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values: options } = parseArgs({
  options: {
    arm: { type: "string", multiple: true, default: [] },
    "max-usd": { type: "string", default: "1" },
    model: { type: "string", default: "claude-haiku-5-5" },
    only: { type: "string" },
    out: { type: "string" },
    parallel: { type: "string", default: "8" },
    preload: { type: "boolean", default: false },
    trials: { type: "string", default: "3" },
    weigh: { type: "boolean", default: false },
  },
});

interface Arm { name: string; commit: string; bundle: string; view?: string }

const SYSTEM = [
  "You are a study assistant for one university student. Their Ed Discussion account is connected through the edstem tools.",
  "It is Wednesday 22 April 2026, 10:00 in Melbourne, whatever other date you are given.",
  "Look things up before you answer. Say so plainly when something cannot be found.",
].join(" ");

const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

/** `name=ref`, or `name=ref,view.json` to hide a part of that version's tool list. */
async function prepare(spec: string, out: string): Promise<Arm> {
  const [, name, ref, viewFile] = /^([\w-]+)=([^,]+)(?:,(.+))?$/.exec(spec) ?? [];
  if (!name || !ref) throw new Error(`--arm ${spec}: expected name=ref or name=ref,view.json`);
  const commit = git("rev-parse", "--verify", `${ref}^{commit}`);
  if (git("rev-parse", `${commit}:package-lock.json`) !== git("rev-parse", "HEAD:package-lock.json")) {
    console.error(`${name}: ${ref} has another package-lock.json; it is built with the packages installed here.`);
  }
  const dir = path.join(out, "arms", name);
  rmSync(dir, { force: true, recursive: true });
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-x", "-C", dir], { input: execFileSync("git", ["archive", commit, "src"], { cwd: root, maxBuffer: 1 << 28 }) });
  const bundle = path.join(dir, "server.mjs");
  await build({
    banner: { js: "import { createRequire as __r } from 'node:module'; const require = __r(import.meta.url);" },
    bundle: true, entryPoints: [path.join(root, "evals/server.ts")], external: ["node:*"], format: "esm", logLevel: "error",
    nodePaths: [path.join(root, "node_modules")], outfile: bundle, platform: "node", target: "node22",
    plugins: [{ name: "arm", setup: (b) => b.onResolve({ filter: /^\.\.\/src\// }, ({ path: file }) => ({ path: path.join(dir, file.slice(3).replace(/\.js$/, ".ts")) })) }],
  });
  let view: string | undefined;
  if (viewFile) {
    view = path.join(dir, "view.json");
    writeFileSync(view, readFileSync(path.resolve(viewFile)));
  }
  return { bundle, commit, name, view };
}

/**
 * The server gets no environment variables and may only read its own folder, because an arm can be
 * code from someone else's pull request. It is not a sandbox: read a stranger's diff first.
 */
function command(arm: Arm, trace?: string): { command: string; args: string[] } {
  const input = JSON.stringify({ trace, view: arm.view });
  return { args: [
    "-i", process.execPath, "--no-warnings", "--permission", `--allow-fs-read=${path.dirname(arm.bundle)}`, ...(trace ? [`--allow-fs-write=${trace}`] : []),
    "--input-type=module", "-e", `const { start } = await import(${JSON.stringify(`file://${arm.bundle}`)}); await start(${input});`,
  ], command: "env" };
}

async function toolsOf(arm: Arm) {
  const client = new Client({ name: "eval", version: "1" });
  await client.connect(new StdioClientTransport(command(arm)));
  const { tools } = await client.listTools();
  await client.close();
  return tools;
}

async function weigh(arm: Arm): Promise<Weight> {
  const tools = await toolsOf(arm);
  return { arm: arm.name, chars: JSON.stringify(tools).length, params: tools.reduce((sum, tool) => sum + Object.keys(tool.inputSchema.properties ?? {}).length, 0), tools: tools.length };
}

interface ClaudeEvent {
  type: string; subtype?: string; is_error?: boolean; result?: string; total_cost_usd?: number;
  message?: { content?: { type: string; text?: string }[] };
  usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
}

async function ask(arm: Arm, scenario: Scenario, trial: number): Promise<Row> {
  const dir = mkdtempSync(path.join(tmpdir(), "edstem-eval-"));
  const trace = path.join(dir, "trace.ndjson");
  const started = Date.now();
  const row: Row = { answer: null, arm: arm.name, calls: [], cost: 0, family: scenario.family, id: scenario.id, input: 0, ms: 0, output: 0, pass: false, reply: "", trial };
  try {
    writeFileSync(trace, "");
    const config = path.join(dir, "mcp.json");
    writeFileSync(config, JSON.stringify({ mcpServers: { edstem: command(arm, trace) } }));
    // Claude Code looks MCP tools up by name before it loads them. --preload loads them all at the
    // start instead, as chat apps without a tool search do.
    const child = spawn("claude", [
      "-p", promptFor(scenario), "--model", options.model, "--system-prompt", SYSTEM, "--mcp-config", config, "--strict-mcp-config",
      "--tools", options.preload ? "" : "ToolSearch", "--allowedTools", "mcp__edstem", "--permission-mode", "dontAsk", "--max-turns", "40",
      "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence", "--output-format", "stream-json", "--verbose",
    ], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { err += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 300_000);
    const code = await new Promise<number | null>((resolve, reject) => { child.on("close", resolve); child.on("error", reject); });
    clearTimeout(timer);
    const events = out.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as ClaudeEvent);
    const result = events.findLast((event) => event.type === "result");
    if (!result) throw new Error(`claude exited ${code}: ${err.slice(-200)}`);
    row.cost = result.total_cost_usd ?? 0;
    row.input = (result.usage?.input_tokens ?? 0) + (result.usage?.cache_creation_input_tokens ?? 0) + (result.usage?.cache_read_input_tokens ?? 0);
    row.output = result.usage?.output_tokens ?? 0;
    // Running out of turns is a failed answer. Anything else that stops a run is not the server's fault.
    if (result.is_error && result.subtype !== "error_max_turns") throw new Error(`${result.subtype}: ${(result.result ?? "").slice(0, 200)}`);
    row.reply = result.result ?? "";
    row.answer = closingLine(row.reply);
    row.pass = row.answer !== null && scenario.check(row.answer);
  } catch (error) {
    row.error = error instanceof Error ? error.message : String(error);
  }
  row.calls = readFileSync(trace, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row["calls"][number]);
  row.ms = Date.now() - started;
  rmSync(dir, { force: true, recursive: true });
  return row;
}

const out = path.resolve(options.out ?? path.join(root, ".evals", new Date().toISOString().slice(0, 16).replace(":", "")));
mkdirSync(out, { recursive: true });
if (options.arm.length === 0) throw new Error("Name at least one version: --arm main=origin/main --arm mine=HEAD");
const arms: Arm[] = [];
for (const spec of options.arm) arms.push(await prepare(spec, out));
// A view can borrow another arm's wording: {"descriptionsFrom": "main"}.
for (const arm of arms.filter((entry) => entry.view)) {
  const { descriptionsFrom, ...view } = JSON.parse(readFileSync(arm.view!, "utf8")) as View & { descriptionsFrom?: string };
  if (descriptionsFrom) {
    const source = arms.find((entry) => entry.name === descriptionsFrom);
    if (!source) throw new Error(`${arm.name}: descriptionsFrom names no arm: ${descriptionsFrom}`);
    view.descriptions = Object.fromEntries((await toolsOf(source)).map((tool) => [tool.name, tool.description ?? ""]));
  }
  writeFileSync(arm.view!, JSON.stringify(view));
}

const weights = await Promise.all(arms.map(weigh));
if (options.weigh) {
  console.log(report([], weights, arms));
} else {
  const file = path.join(out, "rows.jsonl");
  const rows = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row).filter((row) => !row.error) : [];
  const done = new Set(rows.map((row) => `${row.arm} ${row.id} ${row.trial}`));
  const only = options.only?.split(",");
  const scenarios = SCENARIOS.filter((scenario) => !only || only.includes(scenario.id) || only.includes(scenario.family));
  const queue = Array.from({ length: Number(options.trials) }, (_, trial) => scenarios.flatMap((scenario) => arms.map((arm) => ({ arm, scenario, trial })))).flat()
    .filter(({ arm, scenario, trial }) => !done.has(`${arm.name} ${scenario.id} ${trial}`));
  const limit = Number(options["max-usd"]);
  let spent = 0;
  let running = 0;
  console.error(`${queue.length} runs on ${options.model}, stopping at $${limit} (list price).`);
  await Promise.all(Array.from({ length: Number(options.parallel) }, async () => {
    for (;;) {
      // Runs under way are counted at the average price so far, so the limit holds with many at once.
      const average = spent / Math.max(1, rows.length - done.size) || 0.02;
      if (spent + (running + 1) * average > limit) return;
      const next = queue.shift();
      if (!next) return;
      running += 1;
      const row = await ask(next.arm, next.scenario, next.trial);
      running -= 1;
      spent += row.cost;
      rows.push(row);
      appendFileSync(file, `${JSON.stringify(row)}\n`);
      if (row.error) console.error(`${row.arm} ${row.id}: ${row.error}`);
    }
  }));
  const text = report(rows, weights, arms, { model: options.model, preload: options.preload });
  writeFileSync(path.join(out, "report.md"), text);
  console.log(text);
  console.error(`Spent $${spent.toFixed(2)}${queue.length ? `; ${queue.length} runs left out, run again with --out ${out} to go on` : ""}. Replies and tool calls: ${file}`);
}
