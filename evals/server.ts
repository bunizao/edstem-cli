// The Ed MCP server a CLI user runs, built from one version of src/, over the made-up semester.
// run.ts bundles this file once per arm and points "../src/" at that arm's code.
import { appendFileSync, readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { EdClient } from "../src/ed/client.js";
import { createStdioEdMcpServer } from "../src/mcp.js";
import { ED_API, fakeEdFetch } from "./fake-ed.ts";
import { NOW } from "./world.ts";

/** Changes only what the model sees of the tool list, to measure a part of a change alone. */
export interface View {
  hideTools?: string[];
  hideParams?: string[];
  /** Descriptions to show instead, by tool name. run.ts fills it from another arm. */
  descriptions?: Record<string, string>;
}

type Tool = { name: string; description?: string; inputSchema?: { properties?: Record<string, unknown> } };
type Message = { id?: unknown; method?: string; params?: { name?: string; arguments?: unknown }; result?: { tools?: Tool[]; content?: { text?: string }[]; isError?: boolean }; error?: unknown };

function setClock(): void {
  const RealDate = Date;
  const shift = new RealDate(NOW).getTime() - RealDate.now();
  globalThis.Date = class extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + shift);
      else super(...(args as [string]));
    }
    static override now(): number { return RealDate.now() + shift; }
  } as DateConstructor;
}

export async function start(options: { trace?: string; view?: string }): Promise<void> {
  setClock();
  globalThis.fetch = () => Promise.reject(new Error("The eval has no network."));
  const view: View = options.view ? JSON.parse(readFileSync(options.view, "utf8")) as View : {};
  const client = new EdClient({ apiBaseUrl: ED_API, fetch: fakeEdFetch, maxRetries: 0, token: "eval" });
  const transport = new StdioServerTransport();
  await createStdioEdMcpServer(client).connect(transport);

  const calls = new Map<unknown, Message["params"]>();
  const channel = transport as unknown as { onmessage: (message: Message, extra?: unknown) => void; send: (message: Message, options?: unknown) => Promise<void> };
  const receive = channel.onmessage;
  channel.onmessage = (message, extra) => {
    if (message.method === "tools/call") calls.set(message.id, message.params);
    receive(message, extra);
  };
  const send = channel.send.bind(transport);
  channel.send = (message, extra) => {
    if (message.result?.tools) message = { ...message, result: { ...message.result, tools: narrow(message.result.tools, view) } };
    const call = calls.get(message.id);
    if (call && options.trace) {
      calls.delete(message.id);
      const text = (message.result?.content ?? []).map((part) => part.text ?? "").join("");
      const failed = Boolean(message.error || message.result?.isError);
      appendFileSync(options.trace, `${JSON.stringify({ chars: text.length, failed, input: call.arguments ?? {}, tool: call.name, ...(failed && { text: text.slice(0, 300) }) })}\n`);
    }
    return send(message, extra);
  };
}

function narrow(tools: Tool[], view: View): Tool[] {
  return tools.filter((tool) => !view.hideTools?.includes(tool.name)).map((tool) => {
    const properties = tool.inputSchema?.properties;
    return {
      ...tool,
      ...(view.descriptions?.[tool.name] && { description: view.descriptions[tool.name] }),
      ...(properties && { inputSchema: { ...tool.inputSchema, properties: Object.fromEntries(Object.entries(properties).filter(([name]) => !view.hideParams?.includes(name))) } }),
    };
  });
}
