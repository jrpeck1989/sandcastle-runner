import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPinnedSkills, parseSkillPin, SKILLS_MANIFEST_FILE, type PinnedSkills } from "../core/pinned-skills.ts";

/** Default directory containing bundled pinned skills (works from both `src/` and `dist/`). */
export const BUNDLED_SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));

/** Loads and SHA-256 verifies the bundled skills from disk. */
export const loadBundledSkills = (skillsDir: string = BUNDLED_SKILLS_DIR): PinnedSkills => {
  const manifestPath = resolve(skillsDir, SKILLS_MANIFEST_FILE);
  const raw: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  const pin = parseSkillPin(raw);
  return loadPinnedSkills(pin, (relativePath) => readFileSync(resolve(skillsDir, relativePath), "utf8"));
};
