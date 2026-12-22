# Does a change help an agent?

Unit tests say that a tool works. This says whether an agent answers a student better with it. It asks a small model the same questions through two or more versions of the MCP server and compares what comes back.

```bash
# Free, a few seconds: what each version makes a model read before it starts
npm run eval -- --arm main=origin/main --arm mine=HEAD --weigh

# Asks Claude Haiku through your own Claude Code login
npm run eval -- --arm main=origin/main --arm mine=HEAD
```

The second command stops at $1 of list price unless you pass `--max-usd`. An answer and its grading cost about 0.4 cents, so two versions with the default 2 trials cost about $0.90. **Nothing in CI asks a model.** CI only runs the self-test and prints the size of the tool list in the job summary, so a pull request never costs anyone tokens. If your pull request changes what an agent sees, run the eval yourself and paste `report.md` into it.

## What it does

- **The forum** (`forum/`, `world.ts`, `fake-ed.ts`): 1,023 threads in four units, with slang, corrections, students who are wrong and staff who change their minds. A model wrote them for [Unicorn](https://github.com/TuuHub/unicorn)'s demo. They are not real Ed posts. The real `EdClient` reads them through a fake Ed API: no network, no real course, no writes.
- **The questions** (`questions.json`): 60 questions as students would type them. No answer format, no options, no hint where to look. Each one lists the points a right answer has to state and the threads that prove them. Nine have no answer in the forum, and the right reply says so.
- **The grading** (`grade.ts`): a model reads the whole reply next to those points and threads, without knowing which version wrote it. A reply is right when it states every point and says nothing that the threads contradict. The report also counts false statements, whether the reply names its source, whether the answer comes first, and words.
- **The report** (`report.ts`): the sample is the questions. The ± comes from how much the questions differ from each other, so repeating the same questions does not make a result look surer than it is.

## Where the questions come from

A model read each whole forum and wrote them. It was not told about this repository, its tools or any pull request. Every question and its points were then checked against the threads and reworded or dropped where they were unfair. Then two filters, both run before any version was compared:

- **No forum**: the model answered without tools (`--arm nothing=none`). A question it got right even once in two tries was dropped, because it says nothing about the server. That was 52 of 112.
- **Whole forum**: the model answered with all threads in its prompt. Where it failed, the question and its points were read again and reworded if they were at fault.

## Reading a result

- A difference smaller than its ± is noise. With the default 2 trials the ± is 8 to 10 points, so this finds a change that helps or breaks one answer in ten, not a small one.
- The same version against itself (`--arm main=origin/main --arm same=origin/main`) once came out 7 points apart. Do that check when a result matters, and use `--trials 4` or more before you claim anything.
- Read a few replies in `rows.jsonl` before you believe a number. Each row has the reply, every tool call and the judge's verdict.
- If you changed the server while looking at these questions, write new ones before you claim an improvement.

## What it cannot say

- Only the forum is covered. Lessons, quizzes and marks are not.
- No unit has more than 300 threads, so nothing here shows what happens in a forum of thousands.
- One small model wrote the questions, answers them and grades them. A bigger model may get more out of the same tools.
- The judge sees the threads that matter and the ones a reply cites. It misses an invention about anything else. In a blind check a larger model graded 40 replies first: they agreed on 37, and the judge was wrong on two.

## Options

| Option | Default | |
| --- | --- | --- |
| `--arm name=ref` | | A commit, branch or tag of this repository. Repeat it, the first one is the baseline. `none` answers without tools. |
| `--arm name=ref,view.json` | | The same version with a part of its tool list hidden, to measure one part of a change alone: `{"hideTools": [], "hideParams": [], "descriptionsFrom": "main"}` |
| `--trials` | 2 | Runs per question and version |
| `--only` | all | Question ids or units, comma separated |
| `--preload` | off | Load every tool at the start, as chat apps without a tool search do. Claude Code looks tools up first. |
| `--max-usd` | 1 | Stop here. `--out` with the same folder goes on where it stopped. |
| `--model`, `--judge`, `--parallel`, `--out` | Haiku, Haiku, 8, `.evals/<time>` | |

To test a pull request, fetch it first: `git fetch origin pull/32/head:pr-32`, then `--arm pr=pr-32`. Read its diff before you do. Its server runs on your machine with no environment variables and no access to your files, but it is not a full sandbox.

## Adding a question

Add it to `questions.json` and run `npx vitest run evals`. Then run it with `--arm nothing=none --only <id>`: if the model knows the answer without the forum, leave the question out. Make sure a careful person could read it in only one way, and list only points that the question asks for.
