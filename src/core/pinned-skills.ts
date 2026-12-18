/**
 * Pinned engineering and TDD skill instructions bundled with `sandcastle-runner`.
 * Prompts embed the verified skill files directly so every harness receives the
 * same instructions on clean runners. Every file is verified against its SHA-256
 * checksum in `pin.json` before use.
 */
import { createHash } from "node:crypto";
import { isRecord } from "./primitives.ts";

export const SKILLS_MANIFEST_FILE = "pin.json";

export interface SkillPinFile {
  readonly path: string;
  readonly sha256: string;
}

export interface SkillPinEntry {
  readonly name: string;
  readonly files: readonly SkillPinFile[];
}

export interface SkillPin {
  readonly source: string;
  /** The full 40-hex upstream commit SHA the skill files were copied from. */
  readonly commit: string;
  readonly skills: readonly SkillPinEntry[];
  /** Bundled repository-local skills (such as `make-a-pr`) pinned by SHA-256 checksum. */
  readonly localSkills?: readonly SkillPinEntry[];
}

export interface LoadedSkillFile {
  readonly path: string;
  readonly text: string;
}

export interface LoadedSkillEntry {
  readonly name: string;
  readonly files: readonly LoadedSkillFile[];
}

export interface PinnedSkills {
  readonly source: string;
  readonly commit: string;
  readonly skills: readonly LoadedSkillEntry[];
  readonly localSkills?: readonly LoadedSkillEntry[];
}

/** Required skills bundled for implementation runs. A manifest missing any is refused. */
export const REQUIRED_SKILLS = ["implement", "tdd"] as const;

/** Required local bundled skills (such as PR writing rules). A manifest missing any is refused. */
export const REQUIRED_LOCAL_SKILLS = ["make-a-pr"] as const;

const parseSkillEntries = (
  rawEntries: unknown,
  fieldName: string,
  fail: (problem: string) => never,
): SkillPinEntry[] => {
  if (!Array.isArray(rawEntries)) return fail(`"${fieldName}" must be a list.`);
  return rawEntries.map((skill: unknown): SkillPinEntry => {
    if (!isRecord(skill) || typeof skill.name !== "string" || !Array.isArray(skill.files) || skill.files.length === 0) {
      return fail("each skill needs a name and at least one file.");
    }
    const files = skill.files.map((file: unknown): SkillPinFile => {
      if (!isRecord(file) || typeof file.path !== "string" || typeof file.sha256 !== "string") {
        return fail("each file needs a path and a sha256.");
      }
      if (!/^[\w-]+(\/[\w.-]+)+$/.test(file.path) || file.path.includes("..")) {
        return fail(`"${file.path}" is not a path inside the skills folder.`);
      }
      if (!/^[0-9a-f]{64}$/.test(file.sha256)) {
        return fail(`"${file.path}" needs a SHA-256 checksum.`);
      }
      return { path: file.path, sha256: file.sha256 };
    });
    return { name: skill.name, files };
  });
};

/** Validates the contents of `pin.json`. */
export const parseSkillPin = (raw: unknown): SkillPin => {
  const fail = (problem: string): never => {
    throw new Error(`Invalid skills manifest (${SKILLS_MANIFEST_FILE}): ${problem}`);
  };
  if (!isRecord(raw)) return fail("it must be an object.");

  const { source, commit, skills, localSkills } = raw;
  if (typeof source !== "string" || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(source)) {
    return fail('"source" must be a GitHub repository URL.');
  }
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) {
    return fail('"commit" must be a full commit hash, never a branch or tag.');
  }

  const parsed = parseSkillEntries(skills, "skills", fail);
  for (const name of REQUIRED_SKILLS) {
    if (!parsed.some((skill) => skill.name === name)) {
      return fail(`the "${name}" skill is missing.`);
    }
  }

  const parsedLocal = parseSkillEntries(localSkills, "localSkills", fail);
  for (const name of REQUIRED_LOCAL_SKILLS) {
    if (!parsedLocal.some((skill) => skill.name === name)) {
      return fail(`the "${name}" skill is missing.`);
    }
  }

  return { source, commit, skills: parsed, localSkills: parsedLocal };
};

/** Computes the SHA-256 hex digest of UTF-8 text. */
export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const verifySkillEntries = (
  entries: readonly SkillPinEntry[],
  read: (path: string) => string,
  problems: string[],
): LoadedSkillEntry[] =>
  entries.map((skill) => ({
    name: skill.name,
    files: skill.files.map((file) => {
      let text = "";
      try {
        text = read(file.path);
      } catch {
        problems.push(`${file.path} could not be read.`);
        return { path: file.path, text };
      }
      const actual = sha256Hex(text);
      if (actual !== file.sha256) {
        problems.push(`${file.path} does not match its pinned checksum.`);
      }
      return { path: file.path, text };
    }),
  }));

/** Reads every pinned file via the provided reader and refuses the set on any mismatch. */
export const loadPinnedSkills = (pin: SkillPin, read: (path: string) => string): PinnedSkills => {
  const problems: string[] = [];
  const skills = verifySkillEntries(pin.skills, read, problems);
  const localSkills =
    pin.localSkills === undefined ? undefined : verifySkillEntries(pin.localSkills, read, problems);

  if (problems.length > 0) {
    throw new Error(`Bundled pinned skills cannot be used: ${problems.join(" ")}`);
  }
  return {
    source: pin.source,
    commit: pin.commit,
    skills,
    ...(localSkills === undefined ? {} : { localSkills }),
  };
};

/** Returns the checksum-verified `make-a-pr` writing rules bundled with the skills, if loaded. */
export const getPrWriterRules = (skills: PinnedSkills): string | undefined => {
  const entry = skills.localSkills?.find((skill) => skill.name === "make-a-pr");
  if (entry === undefined || entry.files.length === 0) return undefined;
  return entry.files
    .map((file) => file.text.trim())
    .filter((text) => text !== "")
    .join("\n\n");
};

const repoName = (source: string): string => source.replace("https://github.com/", "");

/** Renders every skill file in full with source commit attribution for prompts. */
export const renderPinnedSkills = (skills: PinnedSkills): string =>
  skills.skills
    .map((skill) =>
      [
        `### Pinned skill: ${skill.name} (${repoName(skills.source)}@${skills.commit})`,
        ...skill.files.flatMap((file) => ["", `File: ${file.path}`, "", file.text.trim()]),
      ].join("\n"),
    )
    .join("\n\n");
