import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createProgram } from "../src/cli.js";
import {
  generateCommandsReferenceMarkdown,
  generateSkillMarkdown,
  writeGeneratedSkill,
} from "../src/skills.js";

describe("generated skill", () => {
  it("keeps SKILL.md concise with CLI + MCP intent routing and splits full CLI reference", () => {
    const program = createProgram();
    const markdown = generateSkillMarkdown(program);
    const commandsRef = generateCommandsReferenceMarkdown(program);

    expect(markdown).toContain("edstem threads read");
    expect(markdown).toContain("get_course_thread");
    expect(markdown).toContain("get_lessons");
    expect(markdown).toContain("get_slides");
    expect(markdown).toContain("meta.remainingIds");
    expect(markdown).toContain("mark_lessons_read");
    expect(markdown).toContain("--fields");
    expect(markdown).toContain("https://edstem.tuuhub.com/mcp");
    expect(markdown).toContain("Successful piped output is JSON by default");
    expect(markdown).toContain("require explicit user intent");
    expect(markdown).toContain("edstem commands --json");
    expect(markdown).toContain("| The user says | CLI | MCP tool | Notes |");
    expect(markdown).toContain("references/commands.md");
    expect(markdown).not.toMatch(/\bFIT\d{4}\b/);
    // Concise skill stays well under 7 KB (~75% smaller than previous 20.7 KB)
    expect(markdown.length).toBeLessThan(7_000);

    expect(commandsRef).toContain("| edstem lessons mark-read");
    expect(commandsRef).not.toMatch(/\bFIT\d{4}\b/);
  });

  it("writes the generated skill and command reference deterministically", async () => {
    const directory = await mkdtemp(join(tmpdir(), "edstem-skill-"));
    const target = join(directory, "SKILL.md");
    const commandsTarget = join(directory, "references", "commands.md");
    const program = createProgram();

    writeGeneratedSkill(program, target);
    const firstSkill = await readFile(target, "utf8");
    const firstCommands = await readFile(commandsTarget, "utf8");
    writeGeneratedSkill(program, target);

    expect(await readFile(target, "utf8")).toBe(firstSkill);
    expect(await readFile(commandsTarget, "utf8")).toBe(firstCommands);
  });
});
