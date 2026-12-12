import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { type CommandDescription } from "@bunizao/cli-kit";
import type { Command } from "commander";

import { commandsJson } from "./commands.js";

export const SKILL_SOURCE = "https://github.com/bunizao/edstem-cli";
export const SKILL_DESCRIPTION =
  "Read and update Ed Discussion (units, threads, lessons, files, quizzes, activity) through the edstem CLI, a local stdio MCP server, or the hosted MCP server. Start from what the user said, not from ids.";

// Rows map user intent to the narrowest CLI command and MCP tool.
// UNIT is the unit's Ed course ID or its code exactly as Ed shows it.
const INTENTS: readonly (readonly [string, string, string, string])[] = [
  ["which units am I in / how are units named here", "`edstem units`", "`list_courses` / `get_user`", "shows id, code, name; copy the code as shown"],
  ["latest threads / unanswered / category in UNIT", "`edstem threads UNIT --limit 20`", "`list_threads`", "add `--unanswered`, `--unread`, `--category`, `--subcategory`"],
  ["any threads about <topic> in UNIT", "`edstem threads search UNIT <words...>`", "`search_threads`", "all words in title/body. Use `maxSnippets` and `includeUrl` for evidence. Follow `meta.nextCursor` with unchanged filters until complete."],
  ["count threads or unanswered questions", "`edstem threads UNIT` for individual rows", "`get_thread_stats`", "sum pages via `meta.nextCursor` until complete. Use `groupBy` for category or type counts."],
  ["review multiple threads", "`edstem threads read ID` per thread", "`get_threads`", "pass up to 20 unique global IDs from `list_threads` or `search_threads`. Use `includeMeta=true` on lists and searches to check completeness. Check batch errors and truncated previews."],
  ["what does thread #N say / read that thread", "`edstem threads read UNIT#N`", "`read_thread` / `get_course_thread` / `get_thread`", "accepts `UNIT#N` or global thread id"],
  ["what is new since my last catch-up", "`edstem threads UNIT --since last`", "`show_forum_catchup`", "first run: 7d; only complete newest-first listings advance cursor"],
  ["forum activity trends over recent weeks", "`edstem threads UNIT --since 12w`", "`show_thread_activity`", "weekly breakdown by category"],
  ["star, watch, vote, or change read state (when asked)", "`edstem threads star UNIT#N --dry-run`", "CLI only", "paired undo verbs; `--comment ID` for upvote; `mark-read UNIT --all`; repeat with `--yes`"],
  ["archive a unit's forum and attachments", "`edstem threads export UNIT --dest DIR`", "CLI only", "resumes completed threads; `--force` refreshes; `--no-files` keeps remote links"],
  ["my posts / did anyone reply to me", "`edstem activity [UNIT]`", "`list_activity`", ""],
  ["which lessons, weeks or modules exist / unfinished", "`edstem lessons UNIT`", "`list_lessons` / `list_modules` / `show_lesson_progress`", "filter with `--status unattempted` or `--module <text>`"],
  ["what's in a lesson / read slides", "`edstem lessons read <id> --outline`", "`read_lesson` / `get_lesson` / `read_slide` / `get_slide`", "use `--outline` or `includeContent: false` to discover slide ids first"],
  ["review multiple lessons or slides", "`edstem lessons read <id>` per lesson", "`get_lessons` / `get_slides`", "up to 20 IDs. Lessons default to outlines. Check `meta.remainingIds` and truncated previews."],
  ["teach or quiz me on a lesson", "`edstem lessons read <id>`", "`show_lesson_guide`", "read lesson first, then pass study sections & practice quiz"],
  ["my grades / assignment mark", "`edstem grades UNIT [words...]`", "`list_grades`", "own final submissions only; `unreleased` until staff publish"],
  ["list or download slides / thread files", "`edstem files get <lesson id> --dest DIR`", "`list_lesson_files` / `list_thread_files`", "`files list` first to inspect available files"],
  ["quiz questions / saved responses", "`edstem slides show <slide id> --section questions`", "`list_slide_questions` / `list_slide_responses`", "`--section responses` for saved answers"],
  ["mark lessons read or complete (when asked)", "`edstem lessons mark-read UNIT [words...] --dry-run`", "`mark_lessons_read`", "repeat with `--yes` on CLI"],
  ["answer or submit a quiz (when asked)", "`edstem slides submit <slide id> --question ID --choice N`", "`submit_slide_answer` / `submit_slide`", "submit slide without `--question` to finalise"],
  ["post a thread or reply (when asked)", "`edstem threads send UNIT --title T --body-file F --dry-run`", "`create_thread` / `reply_thread`", "CLI: `replies send UNIT#N`; MCP requires posting enabled"],
  ["is my token working", "`edstem auth status`", "`get_user`", ""],
];

export function writeGeneratedSkill(
  program: Command,
  target = "SKILL.md",
  commandsTarget = join(dirname(target), "references", "commands.md")
): void {
  writeFileSync(target, generateSkillMarkdown(program), "utf8");
  mkdirSync(dirname(commandsTarget), { recursive: true });
  writeFileSync(commandsTarget, generateCommandsReferenceMarkdown(program), "utf8");
}

export function generateSkillMarkdown(_program: Command): string {
  return `---
name: edstem-cli
description: ${SKILL_DESCRIPTION}
---

# edstem-cli

Choose the narrowest surface for the environment:
- \`edstem\` — shell access, scripts, deterministic automation.
- \`edstem-mcp\` — local stdio MCP server (reads \`EDSTEM_TOKEN\` or saved login).
- \`https://edstem.tuuhub.com/mcp\` — hosted Streamable HTTP MCP with OAuth.

## What the user says, and what to run

\`UNIT\` is the course ID or exact code shown by \`edstem units\` / \`list_courses\`. Never assume a code format or ask for numeric IDs when a code or \`UNIT#N\` works. If a code matches multiple enrolments, use the numeric ID from \`edstem units --archived\`. Every MCP \`courseId\` accepts \`UNIT\` directly.

${markdownTable(["The user says", "CLI", "MCP tool", "Notes"], INTENTS.map((row) => [...row]))}

## Agent rules

- Run the narrowest command or tool that answers the request; one call per intent.
- Successful piped output is JSON by default. Use \`--fields\` to retain only needed top-level fields.
- Use \`--json\`, \`--yaml\`, or \`--table\` only when overriding TTY-based format selection.
- The \`read\` verb prints Markdown and never mutates upstream state.
- For large lessons, browse slide IDs with \`edstem lessons read <id> --outline\` / \`read_lesson(outline: true)\` / \`get_lesson(includeContent: false)\` before fetching individual slides.
- Commands marked as mutating require explicit user intent and either interactive confirmation or \`--yes\`. Use \`--dry-run\` first to preview plans.
- Category, subcategory, module, and type filters must match Ed's exact spelling; invalid values return the available values for that unit.
- Treat Ed API tokens as passwords; never print, log, or commit them.
- \`edstem commands --json\` is the machine-readable source of truth for the command tree.

## Setup

\`\`\`bash
npm install -g edstem-cli
export EDSTEM_TOKEN="your-token"
export EDSTEM_REGION="au" # au, us, or eu
edstem units
\`\`\`

Or run \`edstem auth login\` (opens browser unless \`--no-browser\`, auto-detects region, shares credentials with \`edstem-mcp\`). Non-interactive: \`edstem auth login --region us --token-stdin\`. Env vars (\`EDSTEM_TOKEN\`, \`EDSTEM_REGION\`, \`EDSTEM_BASE_URL\`) override saved credentials.

## CLI reference & errors

- Full command and option table: [references/commands.md](references/commands.md) (or \`edstem commands --json\`).
- Global options: \`--json\`, \`--yaml\`, \`--table\`, \`--fields a,b\`, \`--output FILE\`, \`--verbose\`, \`--no-color\`, \`--yes\`, \`--dry-run\`, \`--fresh\`.
- Errors print once on stderr. Exit codes: 0 success, 1 network/config/unexpected, 2 usage, 3 auth, 4 not found, 5 upstream, 130 cancelled.
`;
}

export function generateCommandsReferenceMarkdown(program: Command): string {
  const metadata = commandsJson(program);
  const cliRows = metadata.commands.flatMap((command) => collectCommands(command));
  return `# edstem CLI reference

Generated from \`edstem commands --json\`.

${markdownTable(["Command", "Description", "Arguments", "Options", "Mutating"], cliRows)}

Global options: \`--json\`, \`--yaml\`, \`--table\`, \`--fields a,b\`, \`--output FILE\`, \`--verbose\`, \`--no-color\`, \`--yes\`, \`--dry-run\`, and \`--fresh\`.

Run \`edstem commands --json\` for machine-readable metadata, including aliases, enum values, and mutation markers.
`;
}

function collectCommands(command: CommandDescription, parent: string[] = []): string[][] {
  const path = [...parent, command.name];
  const row = [
    `edstem ${path.join(" ")}`,
    command.description,
    command.positionals.map((argument) => {
      const suffix = argument.variadic ? "..." : "";
      return argument.required ? `<${argument.name}${suffix}>` : `[${argument.name}${suffix}]`;
    }).join(" "),
    // cli-kit's description has no hidden bit; a hidden alias is the only option without help text.
    command.options.filter((option) => option.description).map((option) => option.flags).join("<br>"),
    command.mutating ? "yes" : "no",
  ];
  return [row, ...command.commands.flatMap((child) => collectCommands(child, path))];
}

function markdownTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(escapeCell).join(" | ")} |`),
  ].join("\n");
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\n/g, "<br>");
}
