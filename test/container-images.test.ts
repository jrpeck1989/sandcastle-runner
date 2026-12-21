import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  collectDisableAutoUpdateEnv,
  CONVENIENCE_IMAGE_VARIANTS,
  DEFAULT_IMAGE_BIN_DIR,
  DEFAULT_IMAGE_MANIFEST_PATH,
  getBinaryArtifact,
  getHarnessBinariesManifest,
  HARNESS_BINARY_NAMES,
  parseDockerfileInstructions,
  TARGET_ARCHITECTURES,
  type ConvenienceImageVariant,
} from "../src/core/harness-binaries.ts";

const root = new URL("../", import.meta.url);
const fileExists = (relativePath: string): boolean => existsSync(new URL(relativePath, root));
const read = (relativePath: string): string => readFileSync(new URL(relativePath, root), "utf8");

const DIGEST_PINNED_FROM = /^[^\s]+@sha256:[0-9a-f]{64}(?:\s+AS\s+[\w-]+)?$/i;
const ADD_CHECKSUM_PATTERN = /^--checksum=sha256:([0-9a-f]{64})(?:\s+--chmod=\d{4})?\s+(https:\/\/\S+)\s+(\S+)$/;
const EMUDHRA_CA_MIN_VERSION = "20250419~deb12u2";

const CONVENIENCE_BASE_PREFIXES: Readonly<Record<ConvenienceImageVariant, string>> = {
  node24: "node:24-bookworm-slim@sha256:",
  python: "python:3.13-slim-bookworm@sha256:",
  go: "golang:1.27-bookworm@sha256:",
};

describe("harness-binaries multi-arch Dockerfile", () => {
  const dockerfilePath = "docker/harness-binaries/Dockerfile";

  it("exists and declares TARGETARCH for linux/amd64 and linux/arm64", () => {
    expect(fileExists(dockerfilePath)).toBe(true);
    const instructions = parseDockerfileInstructions(read(dockerfilePath));
    const args = instructions.filter((i) => i.keyword === "ARG").map((i) => i.args);
    expect(args).toContain("TARGETARCH");
  });

  it("downloads every pinned binary for both amd64 and arm64 using ADD --checksum matching the manifest", () => {
    const manifest = getHarnessBinariesManifest();
    const instructions = parseDockerfileInstructions(read(dockerfilePath));
    const addMap = new Map<string, string>();

    for (const instruction of instructions.filter((i) => i.keyword === "ADD")) {
      const match = ADD_CHECKSUM_PATTERN.exec(instruction.args);
      expect(match, `ADD instruction on line ${instruction.line} must include --checksum=sha256:...`).not.toBeNull();
      if (match !== null) {
        const [, sha256, url] = match;
        if (url !== undefined && sha256 !== undefined) {
          addMap.set(url, sha256);
        }
      }
    }

    expect(addMap.size).toBe(HARNESS_BINARY_NAMES.length * TARGET_ARCHITECTURES.length);

    for (const binary of HARNESS_BINARY_NAMES) {
      for (const arch of TARGET_ARCHITECTURES) {
        const artifact = getBinaryArtifact(manifest, binary, arch);
        expect(addMap.get(artifact.url), `${binary} (${arch}) ADD --checksum must match manifest`).toBe(artifact.sha256);
      }
    }
  });

  it("verifies upstream SHA-512 checksums when present in the manifest and never pipes installers to a shell", () => {
    const manifest = getHarnessBinariesManifest();
    const content = read(dockerfilePath);

    expect(content).not.toMatch(/curl\s+[^|\n]*\|\s*(?:ba)?sh/i);
    expect(content).not.toMatch(/wget\s+[^|\n]*\|\s*(?:ba)?sh/i);
    expect(content).not.toMatch(/\bnpm\s+install\s+-g\b/i);

    for (const binary of HARNESS_BINARY_NAMES) {
      for (const arch of TARGET_ARCHITECTURES) {
        const artifact = getBinaryArtifact(manifest, binary, arch);
        if (artifact.sha512 !== undefined) {
          expect(content).toContain(artifact.sha512);
          expect(content).toContain("sha512sum");
        }
        if (artifact.archiveEntry !== undefined) {
          expect(content).toContain(artifact.archiveEntry);
        }
      }
    }
  });

  it("pins all external base images by digest, embeds the machine-readable manifest, and outputs a scratch image", () => {
    const instructions = parseDockerfileInstructions(read(dockerfilePath));
    const froms = instructions.filter((i) => i.keyword === "FROM");
    expect(froms.length).toBeGreaterThan(2);

    const stageAliases = new Set<string>();
    for (const from of froms) {
      const cleaned = from.args.replace(/^--platform=\S+\s+/i, "");
      const asMatch = /\s+AS\s+([\w-]+)$/i.exec(cleaned);
      const imageRef = cleaned.replace(/\s+AS\s+[\w-]+$/i, "").trim();

      if (imageRef !== "scratch" && !imageRef.includes("${") && !stageAliases.has(imageRef)) {
        expect(cleaned, `External FROM "${cleaned}" must be pinned by @sha256 digest`).toMatch(DIGEST_PINNED_FROM);
      }
      if (asMatch?.[1] !== undefined) {
        stageAliases.add(asMatch[1]);
      }
    }

    const finalFrom = froms[froms.length - 1];
    expect(finalFrom?.args.trim()).toBe("scratch");

    const content = read(dockerfilePath);
    expect(content).toContain("src/data/harness-binaries.json");
    expect(content).toContain(DEFAULT_IMAGE_MANIFEST_PATH);
    for (const binary of HARNESS_BINARY_NAMES) {
      expect(content).toContain(`${DEFAULT_IMAGE_BIN_DIR}/${binary}`);
    }
    expect(content).toContain("COPY --from=assemble /out/usr/local/ /usr/local/");
  });
});

describe.each(CONVENIENCE_IMAGE_VARIANTS)("convenience Dockerfile: %s", (variant) => {
  const dockerfilePath = `docker/${variant}/Dockerfile`;

  it("layers cleanly on harness-binaries with one COPY --from line and never re-downloads harness binaries", () => {
    expect(fileExists(dockerfilePath)).toBe(true);
    const content = read(dockerfilePath);
    const instructions = parseDockerfileInstructions(content);

    const args = instructions.filter((i) => i.keyword === "ARG").map((i) => i.args);
    expect(args.some((arg) => arg.startsWith("HARNESS_BINARIES_IMAGE="))).toBe(true);
    // Avoid hardcoding any specific org slug in default image args.
    expect(content).not.toMatch(/ghcr\.io\/[\w-]+\//i);

    const froms = instructions.filter((i) => i.keyword === "FROM");
    expect(froms.some((f) => f.args === "${HARNESS_BINARIES_IMAGE} AS harness-binaries")).toBe(true);

    const runtimeFrom = froms.find((f) => f.args.startsWith(CONVENIENCE_BASE_PREFIXES[variant]));
    expect(runtimeFrom, `${variant} must pin base image ${CONVENIENCE_BASE_PREFIXES[variant]}<digest>`).toBeDefined();
    expect(runtimeFrom?.args).toMatch(DIGEST_PINNED_FROM);

    const copies = instructions.filter((i) => i.keyword === "COPY" && i.args.includes("--from=harness-binaries"));
    expect(copies).toHaveLength(1);
    expect(copies[0]?.args).toBe("--from=harness-binaries /usr/local/ /usr/local/");

    expect(instructions.filter((i) => i.keyword === "ADD")).toHaveLength(0);
    expect(content).not.toMatch(/downloads\.claude\.ai|openai\/codex|anomalyco\/opencode|antigravity-public/i);
    expect(content).not.toMatch(/curl\s+[^|\n]*\|\s*(?:ba)?sh/i);
  });

  it("installs git and up-to-date ca-certificates enforcing the eMudhra minimum version", () => {
    const content = read(dockerfilePath);
    expect(content).toContain("ca-certificates");
    expect(content).toContain("update-ca-certificates");
    expect(content).toContain(EMUDHRA_CA_MIN_VERSION);
    expect(content).toContain("git");
    expect(content).toContain("rm -rf /var/lib/apt/lists/*");
  });

  it("sets auto-update suppression environment variables for all pinned harnesses", () => {
    const manifest = getHarnessBinariesManifest();
    const expectedEnv = collectDisableAutoUpdateEnv(manifest);
    const envBlock = parseDockerfileInstructions(read(dockerfilePath))
      .filter((i) => i.keyword === "ENV")
      .map((i) => i.args)
      .join(" ");

    for (const [key, value] of Object.entries(expectedEnv)) {
      expect(envBlock).toContain(`${key}=${value}`);
    }
  });

  it("configures non-root UID/GID ownership compatible with GitHub-hosted Ubuntu runners and rootless Podman", () => {
    const content = read(dockerfilePath);
    const instructions = parseDockerfileInstructions(content);
    const args = instructions.filter((i) => i.keyword === "ARG").map((i) => i.args);

    expect(args).toContain("AGENT_UID=1000");
    expect(args).toContain("AGENT_GID=1000");

    const users = instructions.filter((i) => i.keyword === "USER");
    expect(users.length).toBeGreaterThanOrEqual(1);
    const finalUser = users[users.length - 1];
    expect(finalUser?.args).toBe("${AGENT_UID}:${AGENT_GID}");

    const workdirs = instructions.filter((i) => i.keyword === "WORKDIR");
    expect(workdirs[workdirs.length - 1]?.args).toBe("/home/agent");

    expect(content).toContain("/home/agent/workspace");
    expect(content).toContain("HOME=/home/agent");
    // GitHub's machines run the container as user 1001, who does not own the home directory.
    expect(content).toContain("chmod -R a+rwX /home/agent\n");

    const entrypoints = instructions.filter((i) => i.keyword === "ENTRYPOINT");
    expect(entrypoints[entrypoints.length - 1]?.args).toBe('["sleep", "infinity"]');
  });

  it("verifies all four harness binaries and the version manifest at build time", () => {
    const content = read(dockerfilePath);
    for (const binary of HARNESS_BINARY_NAMES) {
      expect(content).toContain(`${DEFAULT_IMAGE_BIN_DIR}/${binary}`);
    }
    expect(content).toContain(DEFAULT_IMAGE_MANIFEST_PATH);
  });
});

describe("dependabot Docker tracking", () => {
  it("tracks all container image directories alongside npm and github-actions", () => {
    const config = parse(read(".github/dependabot.yml")) as {
      updates: { "package-ecosystem": string; directory: string }[];
    };
    const entries = config.updates.map((u) => `${u["package-ecosystem"]}:${u.directory}`);
    expect(entries).toEqual(
      expect.arrayContaining([
        "npm:/",
        "github-actions:/",
        "docker:/docker/harness-binaries",
        "docker:/docker/node24",
        "docker:/docker/python",
        "docker:/docker/go",
      ]),
    );
  });
});
