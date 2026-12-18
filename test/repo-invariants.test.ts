import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import eslintConfig from "../eslint.config.js";
import { runCli } from "../src/cli/index.ts";
import vitestConfig from "../vitest.config.ts";

const root = new URL("../", import.meta.url);
const read = (relativePath: string): string => readFileSync(new URL(relativePath, root), "utf8");
const json = (relativePath: string): unknown => JSON.parse(read(relativePath));

interface WorkflowStep {
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  "timeout-minutes"?: number;
}
interface WorkflowJob {
  "timeout-minutes"?: number;
  permissions?: unknown;
  uses?: string;
  steps?: WorkflowStep[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
}

const listFilesRecursive = (dirUrl: URL): string[] => {
  const results: string[] = [];
  for (const entry of readdirSync(dirUrl)) {
    const child = new URL(entry, dirUrl);
    if (statSync(child).isDirectory()) {
      results.push(...listFilesRecursive(new URL(`${entry}/`, dirUrl)));
    } else {
      results.push(child.pathname);
    }
  }
  return results;
};

describe("package and shared check command", () => {
  const pkg = json("package.json") as {
    name: string;
    license: string;
    type: string;
    engines: { node: string };
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
  };

  it("declares an Apache-2.0 Node >=24.11 ESM package with a unified check script", () => {
    expect(pkg.name).toBe("sandcastle-runner");
    expect(pkg.license).toBe("Apache-2.0");
    expect(pkg.type).toBe("module");
    expect(pkg.engines.node).toBe(">=24.11");
    expect(pkg.scripts.check).toBe("npm run typecheck && npm run lint && npm run build && npm run test");
  });

  it("builds the CLI on install from a git URL, since dist/ is not committed", () => {
    // npm runs `prepare` (with devDependencies installed) when a package is
    // installed from git, e.g. `npx github:jrpeck1989/sandcastle-runner#<sha>`.
    // Without it the `bin` entry points at a missing dist/cli/index.js.
    expect(pkg.scripts.prepare).toBe("npm run build");
    expect(read(".gitignore").split("\n")).toContain("dist/");
  });

  it("pins @ai-hero/sandcastle to an exact version in manifest and lockfile", () => {
    expect(pkg.dependencies["@ai-hero/sandcastle"]).toBe("0.19.0");
    const lock = json("package-lock.json") as { packages: Record<string, { version?: string }> };
    expect(lock.packages["node_modules/@ai-hero/sandcastle"]?.version).toBe("0.19.0");
  });

  it("documents the shared check command in agent instructions", () => {
    expect(read("CLAUDE.md").trim()).toBe("@AGENTS.md");
    expect(read("AGENTS.md")).toContain("npm run check");
  });
});

describe("CI workflow guardrails", () => {
  const ci = parse(read(".github/workflows/ci.yml")) as Workflow;
  const jobs = Object.values(ci.jobs);
  const steps = jobs.flatMap((job) => job.steps ?? []);

  it("runs on every pull request (any base branch) and on pushes to main", () => {
    expect(ci.on).toHaveProperty("pull_request");
    expect(ci.on.pull_request).toBeNull();
    expect(ci.on.push).toEqual({ branches: ["main"] });
    const checkRuns = ci.jobs.check?.steps?.map((step) => step.run) ?? [];
    expect(checkRuns).toContain("npm run check");
  });

  it("runs a SHA-256 verified full-history gitleaks secret scan", () => {
    const scan = ci.jobs["secret-scan"];
    expect(scan?.steps?.[0]?.with?.["fetch-depth"]).toBe(0);
    expect(scan?.steps?.some((step) => step.run?.includes("sha256sum --check"))).toBe(true);
    expect(scan?.steps?.some((step) => step.run?.includes('gitleaks" git'))).toBe(true);
  });

  it("restricts permissions to contents:read with no privileged triggers", () => {
    expect(ci.permissions).toEqual({ contents: "read" });
    for (const job of jobs) expect(job.permissions).toBeUndefined();
    expect(ci.on).not.toHaveProperty("pull_request_target");
    expect(ci.on).not.toHaveProperty("workflow_run");
  });

  it("pins every GitHub Action to a full 40-hex commit SHA and disables credential persistence", () => {
    const refs = [...jobs.map((job) => job.uses), ...steps.map((step) => step.uses)].filter(
      (ref): ref is string => ref !== undefined,
    );
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
    }
    for (const step of steps.filter((s) => s.uses?.startsWith("actions/checkout@"))) {
      expect(step.with?.["persist-credentials"]).toBe(false);
    }
  });

  it("bounds every job and runs npm ci --ignore-scripts", () => {
    for (const job of jobs) {
      expect(job["timeout-minutes"]).toBeGreaterThan(0);
      expect(job["timeout-minutes"]).toBeLessThanOrEqual(15);
    }
    const installs = steps.filter((step) => /\bnpm (ci|install|i)\b/.test(step.run ?? ""));
    expect(installs.length).toBeGreaterThan(0);
    for (const step of installs) {
      expect(step["timeout-minutes"]).toBeLessThanOrEqual(5);
      expect(step.run).toBe("npm ci --ignore-scripts");
    }
  });
});

describe("generated paths synchronization", () => {
  const { paths } = json("generated-paths.json") as { paths: string[] };

  it("keeps .gitignore, ESLint, and Vitest exclusions synchronized", () => {
    expect(paths).toEqual(expect.arrayContaining(["node_modules", "dist", ".sandcastle/worktrees", ".sandcastle/logs", "coverage"]));

    const gitignoreLines = read(".gitignore").split("\n");
    for (const entry of paths) expect(gitignoreLines).toContain(`${entry}/`);
    expect(gitignoreLines).toContain(".sandcastle/.env");
    expect(gitignoreLines).toContain(".env");

    const eslintIgnores = eslintConfig.flatMap((entry) => entry.ignores ?? []);
    for (const entry of paths) expect(eslintIgnores).toContain(`${entry}/`);

    const vitestExcludes = vitestConfig.test?.exclude ?? [];
    for (const entry of paths) expect(vitestExcludes).toContain(`${entry}/**`);
  });
});

describe("pure core architectural boundary", () => {
  const FORBIDDEN_CORE_IMPORT =
    /\b(?:from|import)\s+["'](?:@ai-hero\/sandcastle(?:\/[^"']*)?|(?:node:)?(?:fs|fs\/promises|child_process|http|https|http2|net|tls|dns|dgram|os|process|readline|worker_threads)|\.\.\/(?:adapters|cli)\/[^"']*)["']/;

  it("forbids I/O and @ai-hero/sandcastle imports anywhere under src/core/", () => {
    const coreFiles = listFilesRecursive(new URL("src/core/", root)).filter((path) => path.endsWith(".ts"));
    expect(coreFiles.length).toBeGreaterThan(0);
    for (const filePath of coreFiles) {
      const content = readFileSync(filePath, "utf8");
      expect(content, `${filePath} must not import I/O modules, adapters, CLI, or @ai-hero/sandcastle`).not.toMatch(FORBIDDEN_CORE_IMPORT);
    }
  });
});

describe("CLI scaffold", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints usage on --help and validates project configs via the validate subcommand", async () => {
    const help = await runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("sandcastle-runner");

    const dir = mkdtempSync(join(tmpdir(), "sandcastle-runner-cli-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "sandcastle-runner.config.json"), JSON.stringify({ schemaVersion: 1 }));

    const valid = await runCli(["validate"], dir);
    expect(valid.exitCode).toBe(0);
    expect(valid.stdout).toContain("Valid configuration");

    writeFileSync(join(dir, "sandcastle-runner.config.json"), JSON.stringify({ schemaVersion: 99 }));
    const invalid = await runCli(["validate"], dir);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).toContain("CONFIG_UNSUPPORTED_SCHEMA_VERSION");
  });
});
