// One question to `claude -p` on the caller's own login, with nothing of their setup loaded.
import { spawn } from "node:child_process";

interface Event {
  type: string; subtype?: string; is_error?: boolean; result?: string; structured_output?: unknown; total_cost_usd?: number;
  usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
}
export interface Result { text: string; structured: unknown; cost: number; input: number; output: number }

export async function claude(prompt: string, cwd: string, args: string[]): Promise<Result> {
  const child = spawn("claude", [
    "-p", ...args, "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence", "--output-format", "stream-json", "--verbose",
  ], { cwd, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { err += chunk; });
  child.stdin.on("error", () => {});
  child.stdin.end(prompt);
  const timer = setTimeout(() => child.kill("SIGKILL"), 300_000);
  const code = await new Promise<number | null>((resolve, reject) => { child.on("close", resolve); child.on("error", reject); });
  clearTimeout(timer);
  const result = out.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Event).findLast((event) => event.type === "result");
  if (!result) throw new Error(`claude exited ${code}: ${err.slice(-200)}`);
  // Running out of turns is a failed answer. Anything else that stops a run is not the server's fault.
  if (result.is_error && result.subtype !== "error_max_turns") throw new Error(`${result.subtype}: ${(result.result ?? "").slice(0, 200)}`);
  const { cache_creation_input_tokens: written = 0, cache_read_input_tokens: read = 0, input_tokens: fresh = 0, output_tokens: output = 0 } = result.usage ?? {};
  return { cost: result.total_cost_usd ?? 0, input: fresh + written + read, output, structured: result.structured_output, text: result.result ?? "" };
}
