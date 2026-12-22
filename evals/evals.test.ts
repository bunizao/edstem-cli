import { describe, expect, it } from "vitest";

import { EdClient } from "../src/ed/client.js";
import { listThreads } from "../src/ed/operations.js";
import { ED_API, fakeEdFetch } from "./fake-ed.ts";
import { difference, interval, type Row } from "./report.ts";
import { closingLine, SCENARIOS } from "./scenarios.ts";
import { ALGO, DELETED_NUMBER, thread, world } from "./world.ts";

const client = () => new EdClient({ apiBaseUrl: ED_API, fetch: fakeEdFetch, maxRetries: 0, token: "eval" });

describe("eval questions", () => {
  it.each(SCENARIOS)("$id accepts the truth and rejects an empty or another question's answer", (scenario) => {
    expect(scenario.check(scenario.truth)).toBe(true);
    expect(scenario.check("")).toBe(false);
    expect(scenario.check("I could not find this.")).toBe(false);
    const others = SCENARIOS.filter((other) => other.id !== scenario.id && other.truth !== scenario.truth);
    expect(others.filter((other) => scenario.check(other.truth)).map((other) => other.id)).toEqual([]);
  });

  it("rejects the wrong answers students gave in the forum", () => {
    const check = (id: string, answer: string) => SCENARIOS.find((scenario) => scenario.id === id)!.check(answer);
    expect(check("rules", "8; PDF; 3.11; 5%")).toBe(false);
    expect(check("rules", "6; PDF; 3.11; 10%")).toBe(false);
    expect(check("due-moved", "1 May")).toBe(false);
    expect(check("due-moved", "Tuesday 5 May, 11:55 pm")).toBe(true);
    expect(check("which-unit", "134")).toBe(false);
    expect(check("endorsed", "1021")).toBe(false);
    expect(check("no-staff-yet", `${SCENARIOS.find((scenario) => scenario.id === "no-staff-yet")!.truth}, #1`)).toBe(false);
  });

  it("reads the last closing line, with or without Markdown", () => {
    expect(closingLine("ANSWER: 1\nmore\n**ANSWER:** `TUTOR_BOOKING`")).toBe("TUTOR_BOOKING");
    expect(closingLine("**ANSWER: 5 May**")).toBe("5 May");
    expect(closingLine("It is 5 May.")).toBeNull();
  });
});

describe("eval world", () => {
  it("serves the real client", async () => {
    const heapq = await client().fetchThread(thread("heapq").id);
    expect(heapq.answers.map((answer) => answer.author?.courseRole)).toEqual(["student", "tutor"]);
    expect((await listThreads(client(), { courseId: "FIT2004", limit: 5, query: "heapq", sort: "new" })).map((entry) => entry.number)).toEqual([thread("heapq").number]);
    await expect(client().fetchCourseThread(ALGO, DELETED_NUMBER)).rejects.toThrow();
    await expect(client().fetchLesson(world.lessons[0]!.id)).resolves.toMatchObject({ title: "Week 1: Getting started" });
  });

  it("keeps the long forum's question out of reach of one scan", () => {
    const { at, courseId } = thread("replit");
    expect(world.threads.filter((entry) => entry.courseId === courseId && entry.at > at).length).toBeGreaterThan(1000);
  });
});

describe("eval statistics", () => {
  const row = (arm: string, id: string, pass: boolean): Row => ({ answer: null, arm, calls: [], cost: 0, family: "everyday", id, input: 0, ms: 0, output: 0, pass, reply: "", trial: 0 });

  it("gives an interval that never claims certainty", () => {
    expect(interval(10, 10)[0]).toBeLessThan(0.8);
    expect(interval(0, 0)).toEqual([0, 1]);
  });

  it("compares two versions question by question", () => {
    const rows = [row("a", "x", false), row("a", "y", true), row("b", "x", true), row("b", "y", true), row("b", "only-b", false)];
    expect(difference(rows, "a", "b")!.delta).toBe(0.5);
    expect(difference(rows, "a", "missing")).toBeNull();
  });
});
