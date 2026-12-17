/**
 * Versioned, checksum-pinned harness CLI binary manifest and pure validator.
 *
 * Defines the canonical binary versions, multi-arch download URLs, and
 * cryptographic checksums shipped in the `harness-binaries` container image
 * so polyglot projects can `COPY --from=...` in a single line without
 * base-image lock-in.
 */
import harnessBinariesJson from "../data/harness-binaries.json" with { type: "json" };
import { isHarnessId, type HarnessId } from "./harness-registry.ts";
import { describeValue, isRecord } from "./primitives.ts";

export const HARNESS_BINARIES_MANIFEST_VERSION = 1 as const;

export const HARNESS_BINARY_NAMES = ["claude", "codex", "agy", "opencode"] as const;
export type HarnessBinaryName = (typeof HARNESS_BINARY_NAMES)[number];

export const TARGET_ARCHITECTURES = ["amd64", "arm64"] as const;
export type TargetArch = (typeof TARGET_ARCHITECTURES)[number];

export const BINARY_ARTIFACT_FORMATS = ["binary", "tar.gz"] as const;
export type BinaryArtifactFormat = (typeof BINARY_ARTIFACT_FORMATS)[number];

export const CONVENIENCE_IMAGE_VARIANTS = ["node24", "python", "go"] as const;
export type ConvenienceImageVariant = (typeof CONVENIENCE_IMAGE_VARIANTS)[number];

export const DEFAULT_IMAGE_BIN_DIR = "/usr/local/bin";
export const DEFAULT_IMAGE_MANIFEST_PATH = "/usr/local/share/sandcastle/harness-binaries.json";

export const HARNESS_BINARY_TO_ID: Readonly<Record<HarnessBinaryName, HarnessId>> = {
  claude: "claude-code",
  codex: "codex",
  agy: "antigravity",
  opencode: "opencode",
};

export interface BinaryArtifact {
  readonly url: string;
  readonly sha256: string;
  readonly sha512?: string;
  readonly archiveEntry?: string;
}

export interface HarnessBinaryEntry {
  readonly harness: HarnessId;
  readonly version: string;
  readonly installPath: string;
  readonly format: BinaryArtifactFormat;
  readonly versionArgs: readonly string[];
  readonly disableAutoUpdateEnv: Readonly<Record<string, string>>;
  readonly artifacts: Readonly<Record<TargetArch, BinaryArtifact>>;
}

export interface HarnessBinariesImagePaths {
  readonly binDir: string;
  readonly manifestPath: string;
}

export interface HarnessBinariesManifest {
  readonly manifestVersion: typeof HARNESS_BINARIES_MANIFEST_VERSION;
  readonly imagePaths: HarnessBinariesImagePaths;
  readonly binaries: Readonly<Record<HarnessBinaryName, HarnessBinaryEntry>>;
}

export type ManifestIssueCode =
  | "MANIFEST_INVALID_ROOT"
  | "MANIFEST_UNSUPPORTED_VERSION"
  | "MANIFEST_INVALID_IMAGE_PATHS"
  | "MANIFEST_MISSING_BINARY"
  | "MANIFEST_UNKNOWN_BINARY"
  | "MANIFEST_INVALID_BINARY"
  | "MANIFEST_INVALID_VERSION"
  | "MANIFEST_MISSING_ARCHITECTURE"
  | "MANIFEST_INVALID_ARTIFACT"
  | "MANIFEST_INVALID_CHECKSUM"
  | "MANIFEST_DUPLICATE_ARTIFACT";

export interface ManifestValidationIssue {
  readonly code: ManifestIssueCode;
  readonly path: string;
  readonly message: string;
}

export type ManifestParseResult =
  | { readonly ok: true; readonly manifest: HarnessBinariesManifest }
  | { readonly ok: false; readonly issues: readonly ManifestValidationIssue[] };

export interface DockerfileInstruction {
  readonly keyword: string;
  readonly args: string;
  readonly line: number;
}

const PINNED_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SHA512_PATTERN = /^[0-9a-f]{128}$/;
const REPEATED_HEX_PATTERN = /^([0-9a-f])\1+$/;
const ENV_VAR_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const SAFE_ARCHIVE_ENTRY_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const FLOATING_URL_SEGMENT = /\/latest(?:\/|$)/i;

export const isHarnessBinaryName = (value: unknown): value is HarnessBinaryName =>
  typeof value === "string" && (HARNESS_BINARY_NAMES as readonly string[]).includes(value);

export const isTargetArch = (value: unknown): value is TargetArch =>
  typeof value === "string" && (TARGET_ARCHITECTURES as readonly string[]).includes(value);

const isCleanAbsolutePath = (value: unknown): value is string => {
  if (typeof value !== "string" || !value.startsWith("/") || /\s/.test(value)) return false;
  if (value.length > 1 && value.endsWith("/")) return false;
  const segments = value.split("/");
  return !segments.includes("..") && !segments.includes(".");
};

const isValidHttpsArtifactUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || /\s/.test(value)) return false;
  if (!value.startsWith("https://")) return false;
  if (FLOATING_URL_SEGMENT.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname.length > 0 && parsed.pathname.length > 1;
  } catch {
    return false;
  }
};

const isValidSha256 = (value: unknown): value is string =>
  typeof value === "string" && SHA256_PATTERN.test(value) && !REPEATED_HEX_PATTERN.test(value);

const isValidSha512 = (value: unknown): value is string =>
  typeof value === "string" && SHA512_PATTERN.test(value) && !REPEATED_HEX_PATTERN.test(value);

const isSafeArchiveEntry = (value: unknown): value is string => {
  if (typeof value !== "string" || !SAFE_ARCHIVE_ENTRY_PATTERN.test(value)) return false;
  const segments = value.split("/");
  return !segments.includes("..") && !segments.includes(".");
};

const parseImagePaths = (raw: unknown, issues: ManifestValidationIssue[]): HarnessBinariesImagePaths | undefined => {
  if (!isRecord(raw)) {
    issues.push({
      code: "MANIFEST_INVALID_IMAGE_PATHS",
      path: "imagePaths",
      message: '"imagePaths" must be an object with binDir and manifestPath.',
    });
    return undefined;
  }

  let valid = true;
  if (!isCleanAbsolutePath(raw.binDir)) {
    issues.push({
      code: "MANIFEST_INVALID_IMAGE_PATHS",
      path: "imagePaths.binDir",
      message: `Invalid binDir "${describeValue(raw.binDir)}". Must be a clean absolute path.`,
    });
    valid = false;
  }
  if (!isCleanAbsolutePath(raw.manifestPath)) {
    issues.push({
      code: "MANIFEST_INVALID_IMAGE_PATHS",
      path: "imagePaths.manifestPath",
      message: `Invalid manifestPath "${describeValue(raw.manifestPath)}". Must be a clean absolute path.`,
    });
    valid = false;
  }
  if (!valid) return undefined;
  return {
    binDir: raw.binDir as string,
    manifestPath: raw.manifestPath as string,
  };
};

const parseArtifact = (
  raw: unknown,
  format: BinaryArtifactFormat,
  path: string,
  issues: ManifestValidationIssue[],
): BinaryArtifact | undefined => {
  if (!isRecord(raw)) {
    issues.push({
      code: "MANIFEST_INVALID_ARTIFACT",
      path,
      message: "Artifact entry must be an object.",
    });
    return undefined;
  }

  let valid = true;
  if (!isValidHttpsArtifactUrl(raw.url)) {
    issues.push({
      code: "MANIFEST_INVALID_ARTIFACT",
      path: `${path}.url`,
      message: `Artifact URL "${describeValue(raw.url)}" must be a pinned HTTPS URL without /latest/.`,
    });
    valid = false;
  }

  if (!isValidSha256(raw.sha256)) {
    issues.push({
      code: "MANIFEST_INVALID_CHECKSUM",
      path: `${path}.sha256`,
      message: `Artifact sha256 "${describeValue(raw.sha256)}" must be a non-placeholder 64-hex lowercase digest.`,
    });
    valid = false;
  }

  let sha512: string | undefined;
  if (raw.sha512 !== undefined) {
    if (!isValidSha512(raw.sha512)) {
      issues.push({
        code: "MANIFEST_INVALID_CHECKSUM",
        path: `${path}.sha512`,
        message: `Artifact sha512 "${describeValue(raw.sha512)}" must be a non-placeholder 128-hex lowercase digest.`,
      });
      valid = false;
    } else {
      sha512 = raw.sha512;
    }
  }

  let archiveEntry: string | undefined;
  if (format === "tar.gz") {
    if (!isSafeArchiveEntry(raw.archiveEntry)) {
      issues.push({
        code: "MANIFEST_INVALID_ARTIFACT",
        path: `${path}.archiveEntry`,
        message: `Archive format "tar.gz" requires a safe relative archiveEntry path.`,
      });
      valid = false;
    } else {
      archiveEntry = raw.archiveEntry;
    }
  } else if (raw.archiveEntry !== undefined) {
    issues.push({
      code: "MANIFEST_INVALID_ARTIFACT",
      path: `${path}.archiveEntry`,
      message: `Raw binary format must not specify archiveEntry.`,
    });
    valid = false;
  }

  if (!valid) return undefined;
  return {
    url: raw.url as string,
    sha256: raw.sha256 as string,
    ...(sha512 !== undefined ? { sha512 } : {}),
    ...(archiveEntry !== undefined ? { archiveEntry } : {}),
  };
};

const parseBinaryEntry = (
  name: HarnessBinaryName,
  raw: unknown,
  binDir: string,
  issues: ManifestValidationIssue[],
): HarnessBinaryEntry | undefined => {
  const path = `binaries.${name}`;
  if (!isRecord(raw)) {
    issues.push({ code: "MANIFEST_INVALID_BINARY", path, message: `Binary "${name}" must be an object.` });
    return undefined;
  }

  let valid = true;
  const expectedHarness = HARNESS_BINARY_TO_ID[name];
  if (!isHarnessId(raw.harness) || raw.harness !== expectedHarness) {
    issues.push({
      code: "MANIFEST_INVALID_BINARY",
      path: `${path}.harness`,
      message: `Binary "${name}" must map to harness "${expectedHarness}", got "${describeValue(raw.harness)}".`,
    });
    valid = false;
  }

  if (typeof raw.version !== "string" || !PINNED_VERSION_PATTERN.test(raw.version)) {
    issues.push({
      code: "MANIFEST_INVALID_VERSION",
      path: `${path}.version`,
      message: `Binary "${name}" version "${describeValue(raw.version)}" must be an exact pinned semver string.`,
    });
    valid = false;
  }

  const expectedInstallPath = `${binDir}/${name}`;
  if (raw.installPath !== expectedInstallPath) {
    issues.push({
      code: "MANIFEST_INVALID_BINARY",
      path: `${path}.installPath`,
      message: `Binary "${name}" installPath must be "${expectedInstallPath}".`,
    });
    valid = false;
  }

  let format: BinaryArtifactFormat | undefined;
  if (typeof raw.format !== "string" || !(BINARY_ARTIFACT_FORMATS as readonly string[]).includes(raw.format)) {
    issues.push({
      code: "MANIFEST_INVALID_BINARY",
      path: `${path}.format`,
      message: `Binary "${name}" format must be one of: ${BINARY_ARTIFACT_FORMATS.join(", ")}.`,
    });
    valid = false;
  } else {
    format = raw.format as BinaryArtifactFormat;
  }

  const versionArgs: string[] = [];
  if (
    !Array.isArray(raw.versionArgs) ||
    raw.versionArgs.length === 0 ||
    !raw.versionArgs.every((arg): arg is string => typeof arg === "string" && arg.trim() !== "")
  ) {
    issues.push({
      code: "MANIFEST_INVALID_BINARY",
      path: `${path}.versionArgs`,
      message: `Binary "${name}" versionArgs must be a non-empty list of non-empty strings.`,
    });
    valid = false;
  } else {
    versionArgs.push(...raw.versionArgs);
  }

  const disableAutoUpdateEnv: Record<string, string> = {};
  if (!isRecord(raw.disableAutoUpdateEnv)) {
    issues.push({
      code: "MANIFEST_INVALID_BINARY",
      path: `${path}.disableAutoUpdateEnv`,
      message: `Binary "${name}" disableAutoUpdateEnv must be an object.`,
    });
    valid = false;
  } else {
    for (const [key, value] of Object.entries(raw.disableAutoUpdateEnv)) {
      if (!ENV_VAR_PATTERN.test(key) || typeof value !== "string" || value.trim() === "") {
        issues.push({
          code: "MANIFEST_INVALID_BINARY",
          path: `${path}.disableAutoUpdateEnv.${key}`,
          message: `Invalid auto-update env var "${key}=${describeValue(value)}".`,
        });
        valid = false;
      } else {
        disableAutoUpdateEnv[key] = value;
      }
    }
  }

  const artifacts: Partial<Record<TargetArch, BinaryArtifact>> = {};
  if (!isRecord(raw.artifacts)) {
    issues.push({
      code: "MANIFEST_INVALID_ARTIFACT",
      path: `${path}.artifacts`,
      message: `Binary "${name}" artifacts must be an object keyed by target architecture.`,
    });
    valid = false;
  } else {
    for (const key of Object.keys(raw.artifacts)) {
      if (!isTargetArch(key)) {
        issues.push({
          code: "MANIFEST_INVALID_ARTIFACT",
          path: `${path}.artifacts.${key}`,
          message: `Unsupported target architecture "${key}". Expected one of: ${TARGET_ARCHITECTURES.join(", ")}.`,
        });
        valid = false;
      }
    }
    for (const arch of TARGET_ARCHITECTURES) {
      if (!(arch in raw.artifacts)) {
        issues.push({
          code: "MANIFEST_MISSING_ARCHITECTURE",
          path: `${path}.artifacts.${arch}`,
          message: `Binary "${name}" is missing required "${arch}" artifact.`,
        });
        valid = false;
        continue;
      }
      if (format !== undefined) {
        const parsedArtifact = parseArtifact(raw.artifacts[arch], format, `${path}.artifacts.${arch}`, issues);
        if (parsedArtifact === undefined) {
          valid = false;
        } else {
          artifacts[arch] = parsedArtifact;
        }
      }
    }
  }

  if (!valid || format === undefined) return undefined;
  return {
    harness: expectedHarness,
    version: raw.version as string,
    installPath: expectedInstallPath,
    format,
    versionArgs,
    disableAutoUpdateEnv,
    artifacts: artifacts as Record<TargetArch, BinaryArtifact>,
  };
};

/** Parses and validates a versioned, checksum-pinned harness binaries manifest. */
export const parseHarnessBinariesManifest = (raw: unknown): ManifestParseResult => {
  const issues: ManifestValidationIssue[] = [];
  if (!isRecord(raw)) {
    return {
      ok: false,
      issues: [{ code: "MANIFEST_INVALID_ROOT", path: "", message: "Harness binaries manifest must be a JSON object." }],
    };
  }

  if (raw.manifestVersion !== HARNESS_BINARIES_MANIFEST_VERSION) {
    issues.push({
      code: "MANIFEST_UNSUPPORTED_VERSION",
      path: "manifestVersion",
      message: `Unsupported manifestVersion "${describeValue(raw.manifestVersion)}". Expected ${HARNESS_BINARIES_MANIFEST_VERSION}.`,
    });
  }

  const imagePaths = parseImagePaths(raw.imagePaths, issues);
  const binDir = imagePaths?.binDir ?? DEFAULT_IMAGE_BIN_DIR;

  const binaries: Partial<Record<HarnessBinaryName, HarnessBinaryEntry>> = {};
  if (!isRecord(raw.binaries)) {
    issues.push({
      code: "MANIFEST_INVALID_BINARY",
      path: "binaries",
      message: '"binaries" must be an object.',
    });
  } else {
    for (const key of Object.keys(raw.binaries)) {
      if (!isHarnessBinaryName(key)) {
        issues.push({
          code: "MANIFEST_UNKNOWN_BINARY",
          path: `binaries.${key}`,
          message: `Unknown harness binary "${key}". Expected one of: ${HARNESS_BINARY_NAMES.join(", ")}.`,
        });
      }
    }
    for (const name of HARNESS_BINARY_NAMES) {
      if (!(name in raw.binaries)) {
        issues.push({
          code: "MANIFEST_MISSING_BINARY",
          path: `binaries.${name}`,
          message: `Required harness binary "${name}" is missing.`,
        });
        continue;
      }
      const parsed = parseBinaryEntry(name, raw.binaries[name], binDir, issues);
      if (parsed !== undefined) binaries[name] = parsed;
    }
  }

  const seenUrls = new Map<string, string>();
  const seenSha256 = new Map<string, string>();
  for (const name of HARNESS_BINARY_NAMES) {
    const entry = binaries[name];
    if (entry === undefined) continue;
    for (const arch of TARGET_ARCHITECTURES) {
      const artifact = entry.artifacts[arch];
      const location = `binaries.${name}.artifacts.${arch}`;
      const existingUrl = seenUrls.get(artifact.url);
      if (existingUrl !== undefined) {
        issues.push({
          code: "MANIFEST_DUPLICATE_ARTIFACT",
          path: `${location}.url`,
          message: `Duplicate artifact URL also used by ${existingUrl}.`,
        });
      } else {
        seenUrls.set(artifact.url, location);
      }

      const existingSha = seenSha256.get(artifact.sha256);
      if (existingSha !== undefined) {
        issues.push({
          code: "MANIFEST_DUPLICATE_ARTIFACT",
          path: `${location}.sha256`,
          message: `Duplicate sha256 digest also used by ${existingSha}.`,
        });
      } else {
        seenSha256.set(artifact.sha256, location);
      }
    }
  }

  if (issues.length > 0 || imagePaths === undefined) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    manifest: {
      manifestVersion: HARNESS_BINARIES_MANIFEST_VERSION,
      imagePaths,
      binaries: binaries as Record<HarnessBinaryName, HarnessBinaryEntry>,
    },
  };
};

let cachedManifest: HarnessBinariesManifest | undefined;

/** Returns the validated bundled harness binaries manifest. */
export const getHarnessBinariesManifest = (): HarnessBinariesManifest => {
  if (cachedManifest !== undefined) return cachedManifest;
  const parsed = parseHarnessBinariesManifest(harnessBinariesJson);
  if (!parsed.ok) {
    throw new Error(`Bundled harness binaries manifest is invalid: ${parsed.issues.map((issue) => issue.message).join("; ")}`);
  }
  cachedManifest = parsed.manifest;
  return cachedManifest;
};

/** Looks up the pinned artifact entry for a harness binary and target architecture. */
export const getBinaryArtifact = (
  manifest: HarnessBinariesManifest,
  binary: HarnessBinaryName,
  arch: TargetArch,
): BinaryArtifact => manifest.binaries[binary].artifacts[arch];

/** Aggregates auto-update suppression environment variables across all pinned harness binaries. */
export const collectDisableAutoUpdateEnv = (manifest: HarnessBinariesManifest): Readonly<Record<string, string>> => {
  const merged: Record<string, string> = {};
  for (const name of HARNESS_BINARY_NAMES) {
    Object.assign(merged, manifest.binaries[name].disableAutoUpdateEnv);
  }
  return merged;
};

/**
 * Parses a Dockerfile into logical instructions by stripping comment lines
 * and joining backslash-escaped line continuations.
 */
export const parseDockerfileInstructions = (content: string): readonly DockerfileInstruction[] => {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const instructions: DockerfileInstruction[] = [];
  let buffer = "";
  let startLine = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    const trimmed = rawLine.trim();
    if (buffer === "") {
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      startLine = index + 1;
    } else if (trimmed.startsWith("#")) {
      continue;
    }

    if (trimmed.endsWith("\\")) {
      const piece = trimmed.slice(0, -1).trimEnd();
      buffer = buffer === "" ? piece : `${buffer} ${piece}`.trim();
      continue;
    }

    const complete = buffer === "" ? trimmed : `${buffer} ${trimmed}`.trim();
    buffer = "";
    const match = /^([A-Za-z]+)\s+([\s\S]*)$/.exec(complete);
    if (match !== null) {
      const keyword = (match[1] ?? "").toUpperCase();
      const args = (match[2] ?? "").replace(/\s+/g, " ").trim();
      instructions.push({ keyword, args, line: startLine });
    }
  }

  return instructions;
};
