# Does a change help an agent?

Unit tests say that a tool works. This says whether an agent answers a student better with it. It asks a small model the same questions through two or more versions of the MCP server and compares what comes back.

```bash
# Free, a few seconds: what each version makes a model read before it starts
npm run eval -- --arm main=origin/main --arm mine=HEAD --weigh

# Asks Claude Haiku through your own Claude Code login
npm run eval -- --arm main=origin/main --arm mine=HEAD
```

The second command stops at $1 of list price unless you pass `--max-usd`. A run costs about a third of a cent, so two versions with the default 3 trials cost about $0.45. **Nothing in CI asks a model.** CI only runs the self-test and prints the size of the tool list in the job summary, so a pull request never costs anyone tokens. If your pull request changes what an agent sees, run the eval yourself and paste `report.md` into it.

## What it does

- **The world** (`world.ts`, `fake-ed.ts`): a made-up semester with five units, about 2,100 threads and a handful of lessons and quizzes. The real `EdClient` reads it through a fake Ed API. No network, no real course, no writes.
- **The questions** (`scenarios.ts`): what a student would ask, in four families. `everyday` is one fact or one thread, `several` needs many threads or lessons at once, `filter` asks what staff did or did not answer, `forum` counts and ranks over more threads than one page holds.
- **The grading**: every question asks for a closing `ANSWER:` line, and code compares it with the world. No model grades anything, so a verdict is free and never changes.
- **The report**: right answers with 95% intervals, input tokens, tool calls and cost, per version, per family and per question. Replies and every tool call are in `rows.jsonl`.

## Reading a result

- Decide what would change your mind before you run it.
- Read the family that your change is about, and check that `everyday` did not get worse. Most real questions are everyday ones.
- A difference smaller than its ± is noise. Run more `--trials` with the same `--out` to add to a round.
- If you changed the server while looking at these questions, write new ones before you claim an improvement.

## Options

| Option | Default | |
| --- | --- | --- |
| `--arm name=ref` | | A commit, branch or tag of this repository. Repeat it, the first one is the baseline. |
| `--arm name=ref,view.json` | | The same version with a part of its tool list hidden, to measure one part of a change alone: `{"hideTools": [], "hideParams": [], "descriptionsFrom": "main"}` |
| `--trials` | 3 | Runs per question and version |
| `--only` | all | Question ids or families, comma separated |
| `--preload` | off | Load every tool at the start, as chat apps without a tool search do. Claude Code looks tools up first. |
| `--max-usd` | 1 | Stop here. `--out` with the same folder goes on where it stopped. |
| `--model`, `--parallel`, `--out` | Haiku, 8, `.evals/<time>` | |

To test a pull request, fetch it first: `git fetch origin pull/32/head:pr-32`, then `--arm pr=pr-32`. Read its diff before you do. Its server runs on your machine with no environment variables and no access to your files, but it is not a full sandbox.

## Adding a question

Plant the fact in `world.ts`, add the question to `scenarios.ts`, and run `npx vitest run evals`. The self-test checks that the grader accepts the truth and rejects every other question's answer. Make sure a careful person could read the question in only one way.
