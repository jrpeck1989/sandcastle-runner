/**
 * Public-repository hygiene guardrails.
 *
 * Scans the repository to ensure zero organisation-specific URLs, internal
 * repository slugs, hardcoded verification issue numbers, reference Actions
 * run IDs, or secret-like literals ever enter this Apache-2.0 codebase.
 *
 * Pattern fragments are assembled dynamically so this file itself never
 * contains literal forbidden tokens.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface HygieneRule {
  readonly category:
    | "internal-org-or-repo"
    | "hardcoded-verification-issue"
    | "internal-actions-run-id"
    | "secret-like-literal";
  readonly description: string;
  readonly pattern: RegExp;
}

export interface HygieneViolation {
  readonly file: string;
  readonly category: HygieneRule["category"];
  readonly description: string;
  readonly line: number;
}

const join = (...parts: string[]): string => parts.join("");

const HYGIENE_RULES: readonly HygieneRule[] = [
  {
    category: "internal-org-or-repo",
    description: "Company / internal organisation reference",
    pattern: new RegExp(join("\\b", "snow", "plow", "\\b"), "i"),
  },
  {
    category: "internal-org-or-repo",
    description: "Internal org solutions slug",
    pattern: new RegExp(join("industry", "-solutions"), "i"),
  },
  {
    category: "internal-org-or-repo",
    description: "Reference enterprise product repository name",
    pattern: new RegExp(join("amazon", "[-\\s]", "connect"), "i"),
  },
  {
    category: "internal-org-or-repo",
    description: "Reference personal repository slug",
    pattern: new RegExp(join("rate", "-my-", "guinness"), "i"),
  },
  {
    category: "internal-org-or-repo",
    description: "Reference personal tracker prefix",
    pattern: new RegExp(join("\\b", "RMG", "-\\d+")),
  },
  {
    category: "internal-org-or-repo",
    description: "Reference product domain terminology",
    pattern: new RegExp(join("\\b", "human", "\\s+", "stylist", "\\b"), "i"),
  },
  {
    category: "hardcoded-verification-issue",
    description: "Hardcoded verification issue constant",
    pattern: new RegExp(join("(?:LIVE_", "VERIFICATION", "_ISSUE|DEFERRED_", "PROVIDERS", "_ISSUE)")),
  },
  {
    category: "hardcoded-verification-issue",
    description: "Hardcoded reference verification/follow-up issue number",
    pattern: new RegExp(join("(?:issue|PR|pull|ticket|follow-up)\\s+#(?:5", "0|5", "8|5", "9|6", "0|6", "1|6", "2)\\b"), "i"),
  },
  {
    category: "internal-actions-run-id",
    description: "Hardcoded reference Actions run ID",
    pattern: new RegExp(join("\\b(?:4990", "8130011|4991", "5406145)\\b")),
  },
  {
    category: "secret-like-literal",
    description: "GitHub token literal",
    pattern: new RegExp(join("\\b(?:gh", "[pousr]_[A-Za-z0-9]{20,}|github_", "pat_[A-Za-z0-9_]{20,})\\b")),
  },
  {
    category: "secret-like-literal",
    description: "Anthropic API key or OAuth token literal",
    pattern: new RegExp(join("\\b", "sk-", "ant-(?:api|oat)[A-Za-z0-9_-]{12,}")),
  },
  {
    category: "secret-like-literal",
    description: "OpenRouter API key literal",
    pattern: new RegExp(join("\\b", "sk-", "or-v1-[A-Za-z0-9]{16,}")),
  },
  {
    category: "secret-like-literal",
    description: "OpenAI project key literal",
    pattern: new RegExp(join("\\b", "sk-", "proj-[A-Za-z0-9_-]{16,}")),
  },
  {
    category: "secret-like-literal",
    description: "Linear API key literal",
    pattern: new RegExp(join("\\b", "lin_", "api_[A-Za-z0-9]{16,}")),
  },
  {
    category: "secret-like-literal",
    description: "Google/Gemini API key literal",
    pattern: new RegExp(join("\\b", "AI", "za[0-9A-Za-z_-]{35}\\b")),
  },
  {
    category: "secret-like-literal",
    description: "AWS access key ID literal",
    pattern: new RegExp(join("\\b", "AK", "IA[0-9A-Z]{16}\\b")),
  },
  {
    category: "secret-like-literal",
    description: "PEM private key header",
    pattern: new RegExp(join("-----BEGIN", " [A-Z0-9 ]*", "PRIVATE KEY-----")),
  },
];

export const scanTextForHygieneViolations = (file: string, content: string): HygieneViolation[] => {
  const violations: HygieneViolation[] = [];
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index] ?? "";
    for (const rule of HYGIENE_RULES) {
      if (rule.pattern.test(lineText)) {
        violations.push({
          file,
          category: rule.category,
          description: rule.description,
          line: index + 1,
        });
      }
    }
  }
  return violations;
};

const repoRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));
const generated = JSON.parse(readFileSync(resolve(repoRoot, "generated-paths.json"), "utf8")) as { paths: string[] };
const SKIP_DIRS = new Set([".git", ...generated.paths.map((entry) => entry.replace(/\/+$/, ""))]);
const SKIP_FILES = new Set([".git", "package-lock.json"]);

const collectRepositoryFiles = (dir: string): string[] => {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = resolve(dir, entry);
    const relPath = relative(repoRoot, fullPath).replace(/\\/g, "/");
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      if (SKIP_DIRS.has(entry) || SKIP_DIRS.has(relPath)) continue;
      files.push(...collectRepositoryFiles(fullPath));
    } else {
      if (SKIP_FILES.has(relPath)) continue;
      files.push(fullPath);
    }
  }
  return files;
};

describe("public-repo hygiene guardrails", () => {
  it("detects internal repo slugs, company names, hardcoded verification issues, Actions run IDs, and secret-like literals", () => {
    const dirtySample = [
      join("https://github.com/", "snow", "plow-ind", "ustry-solutions/", "snow", "plow-signals-", "amazon-", "connect"),
      join("Migrated from ", "rate", "-my-", "guinness ticket ", "RMG", "-250"),
      join("Gated behind issue #5", "0 and issue #5", "8 (LIVE_", "VERIFICATION", "_ISSUE)"),
      join("Confirmed in run 4990", "8130011"),
      join("token=", "gh", "p_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456"),
      join("key=", "sk-", "ant-api03-abcdefghijklmnopqrstuv"),
      join("or=", "sk-", "or-v1-0123456789abcdef0123456789abcdef"),
      join("linear=", "lin_", "api_0123456789abcdef01234567"),
      join("-----BEGIN", " RSA ", "PRIVATE KEY-----"),
    ].join("\n");

    const violations = scanTextForHygieneViolations("synthetic.txt", dirtySample);
    const categories = new Set(violations.map((violation) => violation.category));
    expect(categories).toEqual(
      new Set([
        "internal-org-or-repo",
        "hardcoded-verification-issue",
        "internal-actions-run-id",
        "secret-like-literal",
      ]),
    );
    expect(violations.length).toBeGreaterThanOrEqual(9);
  });

  it("finds zero hygiene violations anywhere in this repository", () => {
    const files = collectRepositoryFiles(repoRoot);
    expect(files.length).toBeGreaterThan(10);

    const allViolations: HygieneViolation[] = [];
    for (const fullPath of files) {
      const relPath = relative(repoRoot, fullPath).replace(/\\/g, "/");
      const content = readFileSync(fullPath, "utf8");
      allViolations.push(...scanTextForHygieneViolations(relPath, content));
    }

    expect(allViolations).toEqual([]);
  });
});
