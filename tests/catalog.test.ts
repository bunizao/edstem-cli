import { operationIntents, operationsFor, runOperation, toolDefinition } from "@bunizao/cli-kit/operations";
import { describe, expect, it, vi } from "vitest";

import * as core from "../src/core.js";
import { edCatalog } from "../src/ed/catalog.js";
import { EdClient, type FetchLike } from "../src/ed/client.js";
import { MCP_TOOL_CATALOG } from "../src/mcp/catalog.js";

describe("Ed Operation catalog", () => {
  it("covers every MCP tool except the interactive views, with the shipped descriptions", () => {
    const names = edCatalog.operations.map((operation) => operation.name);
    expect([...names].sort()).toEqual(MCP_TOOL_CATALOG.map(([name]) => name).filter((name) => !name.startsWith("show_")).sort());
    for (const operation of edCatalog.operations) {
      expect(toolDefinition(operation).description).toBe(MCP_TOOL_CATALOG.find(([name]) => name === operation.name)![1]);
      expect(operation.what.length).toBeGreaterThan(0);
      expect(operation.when.length).toBeGreaterThan(0);
    }
    expect(core.edCatalog).toBe(edCatalog);
  });

  it("marks writes: progress is repeatable, answers and posts are not", () => {
    const flags = Object.fromEntries(edCatalog.operations.filter((op) => op.mutates).map((op) => [op.name, Boolean(op.destructive)]));
    expect(flags).toEqual({ mark_lessons_read: false, submit_slide_answer: true, submit_slide: true, create_thread: true, reply_thread: true });
    // Nothing here touches local files, so a Worker serves the whole catalog.
    expect(operationsFor(edCatalog, { filesystem: false })).toHaveLength(edCatalog.operations.length);
  });

  it("reads 'Use when' out of each description for the skill table", () => {
    const intent = operationIntents(edCatalog.operations).find((candidate) => candidate.tool === "list_grades")!;
    expect(intent.what).toMatch(/^The user's own grades/);
    expect(intent.when).toMatch(/^asks what they got/);
  });

  it("runs with validation against an EdClient", async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(new Response(JSON.stringify({
      user: { id: 1, name: "Test Student", email: "student@example.edu", role: "user" },
      courses: [
        { course: { id: 10, code: "TEST101", name: "Testing", status: "active", year: "2026", session: "S2" }, role: { role: "student" } },
        { course: { id: 11, code: "OLD100", name: "Old", status: "archived", year: "2025", session: "S1" }, role: { role: "student" } },
      ],
    }), { status: 200 }));
    const client = new EdClient({ fetch, token: "test-token" });
    const listCourses = edCatalog.operations.find((op) => op.name === "list_courses")!;
    const courses = await runOperation(listCourses, client, {}) as Array<{ id: number }>;
    expect(courses.map((course) => course.id)).toEqual([10]);
    await expect(runOperation(listCourses, client, { includeArchived: "yes" })).rejects.toThrow(/Invalid input for list_courses/);
  });
});
