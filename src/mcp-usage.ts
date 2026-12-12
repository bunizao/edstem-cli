export const MCP_USAGE = `edstem-mcp - local stdio MCP server for Ed Discussion.

It speaks MCP over stdin/stdout, so an MCP client launches it; there is
nothing to interact with in a terminal.

Options:
  -h, --help     Show this message.
  -V, --version  Show the version.

Authentication reads EDSTEM_TOKEN, then ~/.config/edstem-cli/token
(run \`edstem auth login\` to save one).
Saved credentials include the Ed region. For environment tokens, set
EDSTEM_REGION=au, us, or eu (defaults to au).
Set EDSTEM_WIDGETS=1 to always expose interactive show_* tools, or 0 to disable them (default: auto-detect UI clients).

EDSTEM_MCP_PROFILE selects full (default), minimal, student, research, or readonly.
EDSTEM_MCP_MAX_TOKENS sets a conservative default for budgeted tools (512–1000000).

MCP client configuration:
  {
    "mcpServers": {
      "edstem": {
        "command": "edstem-mcp",
        "env": { "EDSTEM_TOKEN": "your-token", "EDSTEM_REGION": "au" }
      }
    }
  }
`;
