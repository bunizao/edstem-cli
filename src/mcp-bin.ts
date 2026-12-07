import { MCP_USAGE } from "./mcp-usage.js";
import { VERSION } from "./version.js";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(MCP_USAGE);
} else if (args.includes("--version") || args.includes("-V")) {
  process.stdout.write(`${VERSION}\n`);
} else {
  void import("./mcp.js").then(({ runStdioMain }) => runStdioMain());
}
