<p align="center"><a href="https://unicorn.tuuhub.com"><img src=".github/assets/hero.jpg" alt="edstem-cli: Ed Discussion from your terminal, scripts and AI agent, part of unicorn" width="100%"></a></p>

# edstem-cli

**Give your AI agent access to Ed Discussion.**

Catch up on the forum, search threads, read lessons, grab slides, and post when you ask. Use it as a CLI, a local MCP server, or a hosted remote MCP server.

[![npm version](https://img.shields.io/npm/v/edstem-cli?logo=npm)](https://www.npmjs.com/package/edstem-cli)
[![CI](https://github.com/bunizao/edstem-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/bunizao/edstem-cli/actions/workflows/ci.yml)
[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> 🦄 Part of [unicorn](https://unicorn.tuuhub.com). Live tools answer what is there now; unicorn answers what changed.
>
> 📖 **[Read the docs](https://unicorn.tuuhub.com/docs/edstem)**

## Set up

Ask your agent (Claude Code, Codex, or anything with a terminal):

```text
Read https://unicorn.tuuhub.com/docs/edstem/agent-setup.md and set up edstem-cli for me.
```

Or by hand:

```bash
npm install -g edstem-cli
edstem auth login
edstem units
```

`edstem auth login` opens Ed's token page and works out your Ed region.

## Use it from

| Where | How |
| --- | --- |
| Claude, ChatGPT or any web AI | Add `https://edstem.tuuhub.com/mcp` as a custom connector (edstem.org accounts; US and EU [deploy their own](https://unicorn.tuuhub.com/docs/developers/edstem)). [Remote MCP](https://unicorn.tuuhub.com/docs/edstem/mcp-server) |
| Claude Code, Codex, Cursor | Run `edstem-mcp`, or install the [agent skill](https://unicorn.tuuhub.com/docs/edstem/reference/skills). |
| Your terminal and scripts | `edstem` prints tables in a terminal and JSON in a pipe. [Scripting](https://unicorn.tuuhub.com/docs/developers/edstem) |
| Your own Worker or Node code | `import { EdClient } from "edstem-cli/core"`, pass your API token, then `fetchUser()`, `fetchThreads(courseId)`, `fetchThread(id)` and the rest. `edCatalog` from the same import lists every tool with its schema and handler; `detectRegion` finds the region a token belongs to. |

## Study Boooooooooost

Ask in plain language, or run the command yourself:

| Ask your agent | Command |
| --- | --- |
| “What did I miss on the forum?” | `edstem threads UNIT --unread` |
| “Any unanswered questions this week?” | `edstem threads UNIT --unanswered --since 7d` |
| “Find threads about the deadline.” | `edstem threads search UNIT deadline` |
| “Read thread 42 for me.” | `edstem threads read UNIT#42` |
| “What lessons are left in week 2?” | `edstem lessons UNIT --module "Week 2"` |
| “What did I get for assignment 1?” | `edstem grades UNIT assignment 1` |
| “Download this lesson's slides.” | `edstem files get LESSON --dest ./slides` |
| “Archive the whole forum.” | `edstem threads export UNIT --dest ./archive` |

`UNIT` is the course ID or code as Ed shows it. Writes always show a plan and ask first.

## Reviewing threads with MCP

Call `list_threads` or `search_threads` with `includeMeta: true` to distinguish a complete search from one that stopped at a limit. For example, to find unread threads with a small response, pass

```json
{"courseId":100,"unread":true,"fields":["id","title"],"limit":20,"includeMeta":true}
```

The result contains `items` and `meta`. Only `stopReason: "end"` confirms completion from the requested offset. A full result set (`result_limit`) may have more matches. A capped scan (`scan_limit`) may have missed matches even if it returned zero items. To continue, pass `meta.nextCursor` as `cursor` with the same filters, course and credentials, omitting `offset`. Repeat until complete, even after an empty page. Relative dates keep their original cutoff. Ed uses live offsets, so changes during a scan can shift rows. Deduplicate by global ID. Calls without metadata, budget or cursor retain the original array response.

On `search_threads`, set `includeSnippets: true` to add a matching excerpt from the body or title alongside the selected fields. This uses the list response without fetching individual threads.

Use `hasStaffAnswer` on lists and searches to filter by Ed’s explicit staff answer flag. Unknown flags match neither value. For staff replies alone, pass `view: "staff"` to `get_threads`. This includes identifiable staff comments even under student replies. An empty preview means no staff replies could be identified.

Pass the global IDs to `get_threads` in batches of up to 20.

```json
{"threadIds":[5001,5002],"view":"markdown","maxCharsPerThread":1500}
```

Duplicate IDs count once. Check `errors` for individual failures and use `read_thread` for any preview marked `truncated`. The preview limit is 1–8,000 UTF-16 units per thread (default 1,500). Use `view: "triage"` for titles, dates and staff reply indicators without message bodies.

Set `maxChars` (512–1,000,000) on `list_threads`, `search_threads` or `get_threads` to cap the entire JSON payload in UTF-16 units, including escapes and metadata. This excludes the MCP transport envelope. Resume a limited list with `meta.nextCursor` or retry a batch with `meta.remainingIds`. If a single structured row cannot fit, reduce the fields or increase the budget.

For counts only, use `get_thread_stats` with the same course and filters, an optional `query` and optional `groupBy` (`category` or `type`). Answered and unanswered counts cover questions only. Unread and staff-answered counts require explicit Ed flags. Each call counts up to ten pages of 100 threads. Add the counts from each continuation until `meta.complete` is true. A live forum can change between requests.

### Reading controls

- `get_lessons` and `get_slides` accept up to 20 IDs in `lessonIds` or `slideIds`. Lessons default to outlines. Use `view: "markdown"` for bodies. Both accept `maxCharsPerItem` and return per-ID errors and remaining IDs when limited.
- Use `maxTokens` on these batches and the four thread list, search, batch and stats tools. The budget conservatively counts each UTF-8 byte of result JSON as one token. It can substantially underfill a model context. Set `EDSTEM_MCP_MAX_TOKENS` (512–1,000,000) as the server default. Explicit `maxTokens` overrides it. Both character and token limits apply if supplied.
- Select individual metrics such as `metrics.replyCount`. Search supports `maxSnippets` (1–5) and `rankByRelevance` within each page. Cursors recheck the previous row to avoid replaying recent insertions. Restart a scan if the boundary disappears.
- In `read_thread` and Markdown `get_threads`, select `include` sections from `post`, `answers`, `staffAnswers`, `endorsedAnswers` and `comments`. Use `prefer` (staff or endorsed) before `maxAnswers`. Nested and top-level comments share `maxComments`.
- Stats support `groupBy: "day"` (UTC), `top` (1–10 threads by replies), and `responseSample` (1–20 extra detail reads). Mean first reply time uses the earliest top-level non-author response per measurable question. Samples are the first matching questions on each page.

### Agent response formats

Use `format: "compact"` for a list or search with one `columns` array and positional `rows`. Missing values become null. Nested metric fields share a metrics object. Set `includeUrl: true` to include regional links in thread results, batches or details. Custom API hosts have no inferred web URL.

Use `fresh: true` on thread reads and individual or batched lesson reads to bypass cached content. `get_thread`, `get_course_thread` and `get_lesson` support `includeCache: true` to report the source and, when known, fetch time and age. Cursor scans already read live pages.

Check `error.code` for `COURSE_AMBIGUOUS` (choose from candidates), `COURSE_NOT_FOUND`, `INVALID_CURSOR` (restart), `BUDGET_TOO_SMALL`, `AUTH_EXPIRED` or `RATE_LIMITED`. A retry hint applies only to the failed call. Avoid replaying writes.

### MCP discovery

Set `EDSTEM_MCP_PROFILE` before starting the server. The server registers only the selected tools. Existing permission and posting settings still apply.

| Profile | Available tools |
| --- | --- |
| `full` (default) | All permitted tools |
| `minimal` | List courses, list/search/read threads and list/read lessons |
| `research` | Minimal plus batch reads, thread details, stats, modules, slides and attachments |
| `student` | Research plus grades, activity, lesson details, quizzes, progress updates, submissions and supported widgets |
| `readonly` | All read tools and supported widgets, no progress changes, submissions or posting |

Minimal and research omit widgets. An unknown profile fails validation.

## Learn more

- [Install and sign in](https://unicorn.tuuhub.com/docs/edstem/install)
- [Threads](https://unicorn.tuuhub.com/docs/edstem/threads): filters, catch-up, actions
- [Export a forum](https://unicorn.tuuhub.com/docs/edstem/export)
- [Lessons and slides](https://unicorn.tuuhub.com/docs/edstem/lessons-and-slides)
- [Files](https://unicorn.tuuhub.com/docs/edstem/files)
- [Posting](https://unicorn.tuuhub.com/docs/edstem/posting)
- [MCP server](https://unicorn.tuuhub.com/docs/edstem/mcp-server): hosted, local, or your own Worker
- [Configuration](https://unicorn.tuuhub.com/docs/edstem/configuration)
- [Troubleshooting](https://unicorn.tuuhub.com/docs/edstem/troubleshooting)
- [Command reference](https://unicorn.tuuhub.com/docs/edstem/reference)

## Build from source

```bash
npm ci
npm run check
npm test
npm run build
```

## 🦄 Part of unicorn

Live tools answer what is there now; unicorn answers what changed.

| Project | Layer | What it does |
| --- | --- | --- |
| [🦄 unicorn](https://github.com/TuuHub/unicorn) | Memory | Remembers your campus sources and tells your agent what changed. Remote MCP. |
| [moodle-cli](https://github.com/bunizao/moodle-cli) | Live | Moodle. CLI, local and remote MCP. |
| **[edstem-cli](https://github.com/bunizao/edstem-cli)** (you are here) | **Live** | **Ed Discussion. CLI, local and remote MCP.** |
| [ontrack](https://github.com/bunizao/ontrack-cli) | Live | OnTrack and Doubtfire. CLI only. |

📖 [All docs](https://unicorn.tuuhub.com/docs) · [CLIs overview](https://unicorn.tuuhub.com/cli) · [Connect an MCP client](https://unicorn.tuuhub.com/docs/mcp)

## License

[MIT](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for migrated remote MCP attribution.
