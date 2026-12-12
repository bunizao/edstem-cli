import type { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { loadTokenWithSource } from "./auth.js";
import { reportJsonError } from "./cli-error.js";
import { loadConfig } from "./config.js";
import { EdClient } from "./ed/client.js";
import { isMainModule } from "./main.js";
import { MCP_USAGE } from "./mcp-usage.js";
import { createEdMcpServer } from "./mcp/server.js";
import { VERSION } from "./version.js";

export function createStdioEdMcpServer(client: EdClient): McpServer {
  const widgetsEnv = process.env.EDSTEM_WIDGETS?.trim();
  const widgets: boolean | "auto" = widgetsEnv === "1" ? true : widgetsEnv === "0" ? false : "auto";
  return createEdMcpServer({
    profile: process.env.EDSTEM_MCP_PROFILE,
    defaultMaxTokens: process.env.EDSTEM_MCP_MAX_TOKENS,
    canPost: () => process.env.EDSTEM_ALLOW_POSTING === "1",
    canWrite: () => true,
    getClient: () => client,
    widgets,
  });
}

export async function startStdioServer(): Promise<void> {
  const { token, region } = await loadTokenWithSource();
  const config = await loadConfig(undefined, region);
  const client = new EdClient({
    apiBaseUrl: config.apiBaseUrl,
    maxRetries: config.maxRetries,
    retryBaseDelayMs: config.retryBaseDelayMs,
    token,
  });
  await createStdioEdMcpServer(client).connect(new StdioServerTransport());
}

export function runStdioMain(): void {
  void startStdioServer().catch((error) => {
    const reported = reportJsonError(error);
    process.stderr.write(reported.text);
    process.exitCode = reported.exitCode;
  });
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(MCP_USAGE);
  } else if (args.includes("--version") || args.includes("-V")) {
    process.stdout.write(`${VERSION}\n`);
  } else {
    runStdioMain();
  }
}
