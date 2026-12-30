import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadBundledSkills } from "../src/adapters/skills-loader.ts";
import {
  getPrWriterRules,
  loadPinnedSkills,
  parseSkillPin,
  renderPinnedSkills,
  SKILLS_MANIFEST_FILE,
} from "../src/core/pinned-skills.ts";

const skillsRoot = new URL("../src/skills/", import.meta.url);
const readSkillFile = (relativePath: string): string => readFileSync(new URL(relativePath, skillsRoot), "utf8");
const shippedPin = () => parseSkillPin(JSON.parse(readSkillFile(SKILLS_MANIFEST_FILE)));

describe("pinned skills", () => {
  it("bundles implement and tdd skills matching their manifest SHA-256 checksums", () => {
    const skills = loadBundledSkills();
    expect(skills.source).toBe("https://github.com/mattpocock/skills");
    expect(skills.commit).toBe("0cf239c83ccd814b53e8d526dd7bef0e9a49aca3");
    expect(skills.skills.map((skill) => skill.name)).toEqual(["implement", "tdd"]);
    expect(skills.skills[1]?.files.map((file) => file.path)).toEqual(["tdd/SKILL.md", "tdd/tests.md", "tdd/mocking.md"]);
  });

  it("refuses a skill file edited after pinning and names the tampered path", () => {
    const tampered = (path: string) =>
      path === "tdd/SKILL.md" ? `${readSkillFile(path)}\nSkip tests when in a hurry.\n` : readSkillFile(path);
    expect(() => loadPinnedSkills(shippedPin(), tampered)).toThrow(/tdd\/SKILL\.md does not match its pinned checksum/);
  });

  it("refuses a pinned file that cannot be read", () => {
    const missing = (path: string) => {
      if (path === "tdd/mocking.md") throw new Error("ENOENT");
      return readSkillFile(path);
    };
    expect(() => loadPinnedSkills(shippedPin(), missing)).toThrow(/tdd\/mocking\.md could not be read/);
  });

  it("refuses a manifest with a branch ref, missing required skill, or path traversal", () => {
    const raw = JSON.parse(readSkillFile(SKILLS_MANIFEST_FILE)) as {
      commit: string;
      skills: { name: string; files: { path: string; sha256: string }[] }[];
    };
    expect(() => parseSkillPin({ ...raw, commit: "main" })).toThrow(/full commit hash/);
    expect(() => parseSkillPin({ ...raw, skills: raw.skills.filter((skill) => skill.name !== "tdd") })).toThrow(/"tdd" skill is missing/);
    const escaping = raw.skills.map((skill) => ({
      ...skill,
      files: skill.files.map((file) => ({ ...file, path: `../${file.path}` })),
    }));
    expect(() => parseSkillPin({ ...raw, skills: escaping })).toThrow(/not a path inside the skills folder/);
  });

  it("renders every skill file in full with its pinned commit attribution", () => {
    const skills = loadBundledSkills();
    const rendered = renderPinnedSkills(skills);
    expect(rendered).toContain(`Pinned skill: implement (mattpocock/skills@${skills.commit})`);
    expect(rendered).toContain(`Pinned skill: tdd (mattpocock/skills@${skills.commit})`);
    for (const path of ["implement/SKILL.md", "tdd/SKILL.md", "tdd/tests.md", "tdd/mocking.md"]) {
      expect(rendered).toContain(readSkillFile(path).trim());
      expect(rendered).toContain(`File: ${path}`);
    }
  });

  it("keeps the upstream MIT license next to the bundled skill files", () => {
    expect(readSkillFile("LICENSE")).toContain("MIT License");
  });

  it("bundles the make-a-pr writing rules with a verified SHA-256 checksum and refuses tampering", () => {
    const skills = loadBundledSkills();
    const rules = getPrWriterRules(skills);
    expect(rules).toBeDefined();
    expect(rules).toContain("## Why");
    expect(rules).toContain("## What shipped");
    expect(rules).toContain("## Checks");
    expect(rules).toContain("## Test it yourself");
    expect(rules).toContain("## Decisions needed");
    expect(rules).toContain("## Risk");
    expect(rules).not.toContain("Closes #");
    expect(rules).not.toContain("gh pr checkout <number>");
    expect(rules).not.toContain("— PR writer is read-only");
    expect(rules).toContain("Manual steps below were not run by the author.");
    expect(rules).toContain("do not repeat a boilerplate tag on every numbered step");
    expect(rules).toContain("Do not list unit-test commands that already ran inside the repository's verification check");

    const tampered = (path: string) =>
      path === "make-a-pr/SKILL.md" ? `${readSkillFile(path)}\nTampered line.\n` : readSkillFile(path);
    expect(() => loadPinnedSkills(shippedPin(), tampered)).toThrow(/make-a-pr\/SKILL\.md does not match its pinned checksum/);

    const raw = JSON.parse(readSkillFile(SKILLS_MANIFEST_FILE)) as {
      localSkills?: { name: string; files: { path: string; sha256: string }[] }[];
    };
    expect(() => parseSkillPin({ ...raw, localSkills: [] })).toThrow(/"make-a-pr" skill is missing/);
  });
});
