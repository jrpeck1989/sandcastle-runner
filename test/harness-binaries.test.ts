import { describe, expect, it } from "vitest";
import {
  collectDisableAutoUpdateEnv,
  DEFAULT_IMAGE_BIN_DIR,
  DEFAULT_IMAGE_MANIFEST_PATH,
  getBinaryArtifact,
  getHarnessBinariesManifest,
  HARNESS_BINARIES_MANIFEST_VERSION,
  HARNESS_BINARY_NAMES,
  parseDockerfileInstructions,
  parseHarnessBinariesManifest,
  TARGET_ARCHITECTURES,
} from "../src/core/harness-binaries.ts";

const cloneRaw = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;

describe("bundled harness binaries manifest", () => {
  it("loads and validates pinned multi-arch metadata for claude, codex, agy, and opencode", () => {
    const manifest = getHarnessBinariesManifest();

    expect(manifest.manifestVersion).toBe(HARNESS_BINARIES_MANIFEST_VERSION);
    expect(manifest.imagePaths).toEqual({
      binDir: DEFAULT_IMAGE_BIN_DIR,
      manifestPath: DEFAULT_IMAGE_MANIFEST_PATH,
    });
    expect(Object.keys(manifest.binaries).sort()).toEqual([...HARNESS_BINARY_NAMES].sort());

    expect(manifest.binaries.claude.harness).toBe("claude-code");
    expect(manifest.binaries.codex.harness).toBe("codex");
    expect(manifest.binaries.agy.harness).toBe("antigravity");
    expect(manifest.binaries.opencode.harness).toBe("opencode");

    for (const name of HARNESS_BINARY_NAMES) {
      const entry = manifest.binaries[name];
      expect(entry.installPath).toBe(`${DEFAULT_IMAGE_BIN_DIR}/${name}`);
      expect(entry.versionArgs.length).toBeGreaterThan(0);

      for (const arch of TARGET_ARCHITECTURES) {
        const artifact = getBinaryArtifact(manifest, name, arch);
        expect(artifact.url).toMatch(/^https:\/\//);
        expect(artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
        if (entry.format === "tar.gz") {
          expect(artifact.archiveEntry).toBeTruthy();
        } else {
          expect(artifact.archiveEntry).toBeUndefined();
        }
      }
    }

    // Antigravity upstream publishes official SHA-512 checksums in addition to SHA-256.
    expect(manifest.binaries.agy.artifacts.amd64.sha512).toMatch(/^[0-9a-f]{128}$/);
    expect(manifest.binaries.agy.artifacts.arm64.sha512).toMatch(/^[0-9a-f]{128}$/);
  });

  it("collects auto-update suppression environment variables across all harnesses", () => {
    const manifest = getHarnessBinariesManifest();
    const env = collectDisableAutoUpdateEnv(manifest);

    expect(env).toMatchObject({
      DISABLE_UPDATES: "1",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    });
  });
});

describe("parseHarnessBinariesManifest validation", () => {
  it("rejects non-object roots and unsupported manifest versions", () => {
    expect(parseHarnessBinariesManifest(null)).toMatchObject({
      ok: false,
      issues: [{ code: "MANIFEST_INVALID_ROOT" }],
    });

    const badVersion = cloneRaw(getHarnessBinariesManifest()) as Record<string, unknown>;
    badVersion.manifestVersion = 99;
    const result = parseHarnessBinariesManifest(badVersion);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.code)).toContain("MANIFEST_UNSUPPORTED_VERSION");
    }
  });

  it("rejects invalid imagePaths with relative paths or parent traversal", () => {
    const raw = cloneRaw(getHarnessBinariesManifest()) as Record<string, unknown>;
    raw.imagePaths = {
      binDir: "usr/local/bin",
      manifestPath: "/usr/local/../etc/passwd",
    };

    const result = parseHarnessBinariesManifest(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.every((issue) => issue.code === "MANIFEST_INVALID_IMAGE_PATHS")).toBe(true);
      expect(result.issues.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("rejects missing required binaries, unknown binaries, and harness mismatches", () => {
    const missing = cloneRaw(getHarnessBinariesManifest()) as { binaries: Record<string, unknown> };
    delete missing.binaries.opencode;
    const missingResult = parseHarnessBinariesManifest(missing);
    expect(missingResult.ok).toBe(false);
    if (!missingResult.ok) {
      expect(missingResult.issues.map((issue) => issue.code)).toContain("MANIFEST_MISSING_BINARY");
    }

    const extra = cloneRaw(getHarnessBinariesManifest()) as { binaries: Record<string, unknown> };
    extra.binaries.aider = extra.binaries.codex;
    const extraResult = parseHarnessBinariesManifest(extra);
    expect(extraResult.ok).toBe(false);
    if (!extraResult.ok) {
      expect(extraResult.issues.map((issue) => issue.code)).toContain("MANIFEST_UNKNOWN_BINARY");
    }

    const wrongHarness = cloneRaw(getHarnessBinariesManifest()) as { binaries: { codex: { harness: string } } };
    wrongHarness.binaries.codex.harness = "claude-code";
    const mismatchResult = parseHarnessBinariesManifest(wrongHarness);
    expect(mismatchResult.ok).toBe(false);
    if (!mismatchResult.ok) {
      expect(mismatchResult.issues.map((issue) => issue.code)).toContain("MANIFEST_INVALID_BINARY");
    }
  });

  it("rejects floating or unpinned versions", () => {
    for (const badVersion of ["latest", "^2.1.0", "~1.0.0", "*", "2.1.x", " 2.1.345"]) {
      const raw = cloneRaw(getHarnessBinariesManifest()) as { binaries: { claude: { version: string } } };
      raw.binaries.claude.version = badVersion;
      const result = parseHarnessBinariesManifest(raw);
      expect(result.ok, `expected "${badVersion}" to be rejected`).toBe(false);
      if (!result.ok) {
        expect(result.issues.map((issue) => issue.code)).toContain("MANIFEST_INVALID_VERSION");
      }
    }
  });

  it("rejects missing architectures, insecure or unpinned URLs, and invalid or placeholder checksums", () => {
    const missingArm = cloneRaw(getHarnessBinariesManifest()) as { binaries: { claude: { artifacts: Record<string, unknown> } } };
    delete missingArm.binaries.claude.artifacts.arm64;
    const missingArmResult = parseHarnessBinariesManifest(missingArm);
    expect(missingArmResult.ok).toBe(false);
    if (!missingArmResult.ok) {
      expect(missingArmResult.issues.map((issue) => issue.code)).toContain("MANIFEST_MISSING_ARCHITECTURE");
    }

    const badArtifact = cloneRaw(getHarnessBinariesManifest()) as {
      binaries: {
        claude: { artifacts: { amd64: { url: string; sha256: string }; arm64: { url: string; sha256: string } } };
        agy: { artifacts: { amd64: { sha512: string } } };
      };
    };
    badArtifact.binaries.claude.artifacts.amd64.url = "http://downloads.claude.ai/claude";
    badArtifact.binaries.claude.artifacts.amd64.sha256 = "0".repeat(64);
    badArtifact.binaries.claude.artifacts.arm64.url = "https://github.com/example/cli/releases/latest/download/cli";
    badArtifact.binaries.agy.artifacts.amd64.sha512 = "not-a-sha512";

    const result = parseHarnessBinariesManifest(badArtifact);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const codes = new Set(result.issues.map((issue) => issue.code));
      expect(codes).toContain("MANIFEST_INVALID_ARTIFACT");
      expect(codes).toContain("MANIFEST_INVALID_CHECKSUM");
    }
  });

  it("enforces archiveEntry rules for tar.gz vs raw binary formats", () => {
    const missingEntry = cloneRaw(getHarnessBinariesManifest()) as {
      binaries: { codex: { artifacts: { amd64: { archiveEntry?: string } } } };
    };
    delete missingEntry.binaries.codex.artifacts.amd64.archiveEntry;
    expect(parseHarnessBinariesManifest(missingEntry).ok).toBe(false);

    const traversalEntry = cloneRaw(getHarnessBinariesManifest()) as {
      binaries: { codex: { artifacts: { amd64: { archiveEntry: string } } } };
    };
    traversalEntry.binaries.codex.artifacts.amd64.archiveEntry = "../bin/codex";
    expect(parseHarnessBinariesManifest(traversalEntry).ok).toBe(false);

    const unexpectedEntry = cloneRaw(getHarnessBinariesManifest()) as {
      binaries: { claude: { artifacts: { amd64: { archiveEntry?: string } } } };
    };
    unexpectedEntry.binaries.claude.artifacts.amd64.archiveEntry = "claude";
    expect(parseHarnessBinariesManifest(unexpectedEntry).ok).toBe(false);
  });

  it("rejects duplicate artifact URLs or checksums across architectures", () => {
    const dup = cloneRaw(getHarnessBinariesManifest()) as {
      binaries: { claude: { artifacts: { amd64: { url: string; sha256: string }; arm64: { url: string; sha256: string } } } };
    };
    dup.binaries.claude.artifacts.arm64.url = dup.binaries.claude.artifacts.amd64.url;
    dup.binaries.claude.artifacts.arm64.sha256 = dup.binaries.claude.artifacts.amd64.sha256;

    const result = parseHarnessBinariesManifest(dup);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.code)).toContain("MANIFEST_DUPLICATE_ARTIFACT");
    }
  });
});

describe("parseDockerfileInstructions", () => {
  it("joins line continuations, strips comments, and parses instruction keywords", () => {
    const instructions = parseDockerfileInstructions(`
      # Comment line
      FROM scratch AS claude-amd64
      ADD --checksum=sha256:abcdef \\
        https://example.com/claude \\
        /claude
      ENV FOO=1 \\
          BAR=2
      USER 1000:1000
    `);

    expect(instructions).toEqual([
      { keyword: "FROM", args: "scratch AS claude-amd64", line: 3 },
      { keyword: "ADD", args: "--checksum=sha256:abcdef https://example.com/claude /claude", line: 4 },
      { keyword: "ENV", args: "FOO=1 BAR=2", line: 7 },
      { keyword: "USER", args: "1000:1000", line: 9 },
    ]);
  });
});
