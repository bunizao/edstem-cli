# edstem-mcp

MCP server for [Ed Discussion](https://edstem.org): courses, forum threads, lessons and grades for your AI agent. This package starts the server that ships in [edstem-cli](https://github.com/bunizao/edstem-cli).

## Set up

Save an Ed token once:

```bash
npx -y -p edstem-cli edstem auth login
```

Then add the server to your MCP client:

```json
{
  "mcpServers": {
    "edstem": { "command": "npx", "args": ["-y", "edstem-mcp"] }
  }
}
```

In Claude Code: `claude mcp add edstem -- npx -y edstem-mcp`

Already ran `npm install -g edstem-cli`? You have the `edstem-mcp` command and don't need this package.

- [Docs](https://unicorn.tuuhub.com/docs/edstem/mcp-server), including the hosted server for Claude and ChatGPT on the web
- [Source and issues](https://github.com/bunizao/edstem-cli)
