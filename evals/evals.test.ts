import { describe, expect, it } from "vitest";

import { EdClient } from "../src/ed/client.js";
import { listThreads } from "../src/ed/operations.js";
import { ED_API, fakeEdFetch } from "./fake-ed.ts";
import { judgePrompt, names, QUESTIONS, right, sources, type Verdict } from "./grade.ts";
import { difference, type Row, spread } from "./report.ts";
import { allReplies, courses, isStaff, people, threads } from "./world.ts";

describe("eval questions", () => {
  it("have their own ids, expected points and threads that exist", () => {
    expect(new Set(QUESTIONS.map((question) => question.id)).size).toBe(QUESTIONS.length);
    for (const question of QUESTIONS) {
      expect(question.needs.length, question.id).toBeGreaterThan(0);
      expect(sources(question).length, question.id).toBe(question.threads.length);
    }
  });

  it("never tell the assistant how to answer or where to look", () => {
    for (const { ask, id } of QUESTIONS) expect(ask, id).not.toMatch(/answer:|#\d/i);
  });
});

describe("eval forum", () => {
  const client = () => new EdClient({ apiBaseUrl: ED_API, fetch: fakeEdFetch, maxRetries: 0, token: "eval" });

  it("names everyone, and shows no slot of the raw data", () => {
    expect(threads.length).toBe(1023);
    for (const thread of threads) {
      for (const post of [thread, ...allReplies(thread)]) {
        expect(people.has(post.author)).toBe(true);
        expect(post.body).not.toMatch(/\bstudent[2-9]\b/);
      }
    }
  });

  it("serves the real client, and hides who posted anonymously", async () => {
    const thread = threads.find((entry) => entry.anonymous && entry.answers.some((answer) => isStaff(answer.author)))!;
    const read = await client().fetchThread(thread.id);
    expect(read).toMatchObject({ isAnonymous: true, title: thread.title });
    expect(JSON.stringify(read)).not.toContain(people.get(thread.author)!.name);
    expect(await listThreads(client(), { courseId: courses[0]!.code, limit: 5, query: "numpy", sort: "new" })).not.toHaveLength(0);
    await expect(client().fetchCourseThread(courses[0]!.id, 9999)).rejects.toThrow();
  });
});

describe("eval grading", () => {
  const verdict = (change: Partial<Verdict>): Verdict => ({ direct: true, false: [], points: ["stated", "stated"], ...change });

  it("is right only with every point and nothing false", () => {
    expect(right(verdict({}))).toBe(true);
    expect(right(verdict({ points: ["stated", "missing"] }))).toBe(false);
    expect(right(verdict({ false: ["The quiz stays open."] }))).toBe(false);
  });

  it("finds the source thread in a reply by number, link or title", () => {
    const question = QUESTIONS.find((entry) => entry.threads.length > 0)!;
    const [thread] = sources(question);
    expect(names(question, `See #${thread!.number}.`)).toBe(true);
    expect(names(question, `See https://edstem.org/au/courses/1/discussion/${thread!.id}`)).toBe(true);
    expect(names(question, `It is in "${thread!.title}".`)).toBe(true);
    expect(names(question, `See #${thread!.number}0.`)).toBe(false);
  });

  it("shows the judge the threads a reply cites and never the version", () => {
    const question = QUESTIONS.find((entry) => entry.unit === "FIT2004" && !entry.threads.includes(1))!;
    const cited = threads.find((thread) => thread.courseId === courses[0]!.id && thread.number === 1)!;
    expect(judgePrompt(question, "Read #1.")).toContain(cited.title);
    expect(judgePrompt(question, "No idea.")).not.toContain(cited.title);
  });
});

describe("eval statistics", () => {
  const row = (arm: string, id: string, good: boolean, trial = 0): Row =>
    ({ arm, calls: [], cost: 0, id, input: 0, judge: 0, ms: 0, output: 0, reply: "", trial, verdict: { direct: true, false: [], points: [good ? "stated" : "missing"] } });

  it("takes questions as the sample, so repeating one question adds no certainty", () => {
    const once = [row("a", "x", false), row("a", "y", true), row("b", "x", true), row("b", "y", true)];
    const often = Array.from({ length: 10 }, (_, trial) => once.map((entry) => ({ ...entry, trial }))).flat();
    expect(difference(often, "a", "b")).toEqual(difference(once, "a", "b"));
    expect(difference(once, "a", "b")).toMatchObject({ better: 1, mean: 0.5, worse: 0 });
    expect(difference(once, "a", "missing")).toBeNull();
  });

  it("never claims certainty when no question differs", () => {
    expect(spread(Array.from({ length: 60 }, () => 0))).toEqual({ margin: 0.05, mean: 0 });
    expect(spread([1]).margin).toBe(1);
  });
});
