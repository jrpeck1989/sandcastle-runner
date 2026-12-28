/**
 * Refreshes the runner-owned evidence in a pull request description and leaves
 * everything else alone.
 *
 * A restacked pull request is reviewed again without new commits, so its title
 * and description are still right and a person may have edited them. Only the
 * runner's own statements go out of date: the evidence bullets in `## Checks`
 * and the two collapsed blocks. They are recognised by the exact text the
 * runner writes. Anything else, a changed runner block included, is a person's
 * text: it is never removed, and the fresh evidence is added next to it.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */
import { CHANGED_FILES_DETAILS_SUMMARY, GITHUB_PR_BODY_LIMIT, REVIEW_RECORD_SUMMARY } from "./pr-copywriter.ts";

const BLOCK_SUMMARIES = [CHANGED_FILES_DETAILS_SUMMARY, REVIEW_RECORD_SUMMARY] as const;
type BlockSummary = (typeof BLOCK_SUMMARIES)[number];

/** A line of Markdown. `inert` lines sit in fenced code or an HTML comment, so they are never the runner's. */
interface TextPiece {
  readonly kind: "text";
  readonly raw: string;
  readonly inert: boolean;
}

/** One of the runner's collapsed blocks, with what a person put inside or directly behind it. */
interface BlockPiece {
  readonly kind: "block";
  readonly summary: BlockSummary;
  readonly raw: readonly string[];
  readonly added: readonly string[];
}

type Piece = TextPiece | BlockPiece;

interface ParsedBody {
  readonly pieces: readonly Piece[];
  /** The line that ends code or a comment left open at the end of the body, or null. */
  readonly closer: string | null;
}

const plain = (raw: string): string => raw.trimEnd();
const isBlank = (piece: Piece | undefined): boolean => piece?.kind === "text" && plain(piece.raw) === "";

const fenceOpenedBy = (line: string): string | null => {
  const match = /^\s*(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line);
  return match?.[1] ?? match?.[2] ?? null;
};

const closesFence = (line: string, fence: string): boolean => {
  const text = line.trim();
  return text.length >= fence.length && text === (fence[0] ?? "").repeat(text.length);
};

const summaryOf = (line: string): BlockSummary | undefined => {
  const text = line.trim();
  return BLOCK_SUMMARIES.find((summary) => text === `<summary>${summary}</summary>`);
};

/** The runner block that starts on this line, or null when it is not one, or has no clear end. */
const readBlock = (lines: readonly string[], start: number): { readonly block: BlockPiece; readonly next: number } | null => {
  const opening = plain(lines[start] ?? "");
  const oneLine = /^ {0,3}<details(?: open(?:="")?)?>(.*)$/i.exec(opening);
  if (oneLine === null) return null;
  let marker = start;
  if ((oneLine[1] ?? "").trim() === "") {
    marker += 1;
    while (marker < lines.length && plain(lines[marker] ?? "") === "") marker += 1;
  }
  const summary = summaryOf(marker === start ? (oneLine[1] ?? "") : (lines[marker] ?? ""));
  if (summary === undefined) return null;

  // The runner escapes these tags in everything it quotes, so a nested block is always a person's.
  const added: string[] = [];
  let depth = 0;
  let nestedFrom = -1;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    // Another runner block starts before this one ended, so its end is unknown.
    if (index > marker && summaryOf(line.replace(/^\s*<details[^>]*>/i, "")) !== undefined) return null;
    for (const tag of line.matchAll(/<(\/?)details\b[^>]*>/gi)) {
      if (tag[1] === "") {
        depth += 1;
        if (depth === 2 && nestedFrom < 0) nestedFrom = index;
        continue;
      }
      depth -= 1;
      if (depth === 1 && nestedFrom >= 0) {
        if (added.length > 0) added.push("");
        added.push(...lines.slice(nestedFrom, index + 1));
        nestedFrom = -1;
      }
      if (depth === 0) {
        const behind = line.slice(tag.index + tag[0].length);
        if (behind.trim() !== "") added.push(...(added.length > 0 ? [""] : []), behind);
        return { block: { kind: "block", summary, raw: lines.slice(start, index + 1), added }, next: index + 1 };
      }
    }
  }
  return null;
};

const parseBody = (body: string): ParsedBody => {
  const lines = body.split("\n");
  const pieces: Piece[] = [];
  let fence: string | null = null;
  let inComment = false;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const line = plain(raw);
    if (fence !== null) {
      if (closesFence(line, fence)) fence = null;
      pieces.push({ kind: "text", raw, inert: true });
      continue;
    }
    if (inComment || /^ {0,3}<!--/.test(line)) {
      inComment = !line.includes("-->");
      pieces.push({ kind: "text", raw, inert: true });
      continue;
    }
    const found = readBlock(lines, index);
    if (found !== null) {
      pieces.push(found.block);
      index = found.next - 1;
      continue;
    }
    fence = fenceOpenedBy(line);
    pieces.push({ kind: "text", raw, inert: fence !== null });
  }
  return { pieces, closer: fence ?? (inComment ? "-->" : null) };
};

/** The lines after `## Checks` up to the next section or runner block, or null without that heading. */
const checksSection = (pieces: readonly Piece[]): { readonly heading: number; readonly end: number } | null => {
  const matches = (piece: Piece, pattern: RegExp): boolean => piece.kind === "text" && !piece.inert && pattern.test(plain(piece.raw));
  const heading = pieces.findIndex((piece) => matches(piece, /^ {0,3}##\s+Checks(?:\s+#+)?$/i));
  if (heading < 0) return null;
  const end = pieces.findIndex((piece, index) => index > heading && (piece.kind === "block" || matches(piece, /^ {0,3}#{1,2}\s/)));
  return { heading, end: end < 0 ? pieces.length : end };
};

const EVIDENCE = {
  check: /^ {0,3}[-*+] `.+` — \*\*[^*]+\*\* \(verified on `[0-9a-f]{7,40}` against `[^`]+` @ `[0-9a-f]{7,40}`\)\.?/,
  review:
    /^ {0,3}[-*+] Independent review — \*\*approved\*\* on round \d+ after \d+ fix cycle\(s\) by `[^`]*` \/ `[^`]*` \(distinct model verified: (?:yes|no)\)\.?/,
  run: /^ {0,3}[-*+] Pipeline run: \S+/,
} as const;
type EvidenceKind = keyof typeof EVIDENCE;
const EVIDENCE_KINDS: readonly EvidenceKind[] = ["check", "review", "run"];

interface EvidenceLine {
  readonly index: number;
  readonly kind: EvidenceKind;
  readonly text: string;
  /** What a person wrote behind the runner's sentence. */
  readonly remark: string;
  /** Index just past the bullet and its indented lines. */
  readonly end: number;
}

/** Finds the runner's evidence bullets, also under a heading that a person renamed. */
const findEvidence = (pieces: readonly Piece[]): readonly EvidenceLine[] => {
  const found: EvidenceLine[] = [];
  for (const [index, piece] of pieces.entries()) {
    if (piece.kind !== "text" || piece.inert) continue;
    const line = plain(piece.raw);
    for (const kind of EVIDENCE_KINDS) {
      // A run link on its own could be a person's, so it only counts right behind other evidence.
      if (kind === "run" && found.at(-1)?.end !== index) continue;
      const text = EVIDENCE[kind].exec(line)?.[0];
      if (text === undefined) continue;
      let end = index + 1;
      for (let next = pieces[end]; next?.kind === "text" && /^\s+\S/.test(next.raw); next = pieces[end]) end += 1;
      found.push({ index, kind, text, remark: line.slice(text.length), end });
      break;
    }
  }
  return found;
};

interface RunnerParts {
  readonly checksSection: readonly string[];
  readonly evidence: ReadonlyMap<EvidenceKind, string>;
  readonly blocks: ReadonlyMap<BlockSummary, string>;
}

const runnerPartsOf = (runnerBody: string): RunnerParts => {
  const { pieces } = parseBody(runnerBody.replaceAll("\r\n", "\n"));
  const section = checksSection(pieces);
  const checks = section === null ? [] : pieces.slice(section.heading, section.end);
  return {
    checksSection: checks.flatMap((piece) => (piece.kind === "text" ? [piece.raw] : [])),
    evidence: new Map(findEvidence(checks).map(({ kind, text }) => [kind, text])),
    blocks: new Map(pieces.flatMap((piece) => (piece.kind === "block" ? [[piece.summary, piece.raw.join("\n")] as const] : []))),
  };
};

const withoutOuterBlanks = (lines: readonly string[]): readonly string[] => {
  const first = lines.findIndex((line) => plain(line) !== "");
  const last = lines.findLastIndex((line) => plain(line) !== "");
  return first < 0 ? [] : lines.slice(first, last + 1);
};

/** Replaces the evidence bullets where they stand and adds the missing ones. */
const refreshEvidence = (pieces: readonly Piece[], runner: RunnerParts, toPieces: (lines: readonly string[]) => readonly Piece[]): readonly Piece[] | null => {
  if (runner.evidence.size === 0) return pieces;
  const found = findEvidence(pieces);
  const missing = [...runner.evidence].filter(([kind]) => !found.some((line) => line.kind === kind)).map(([, text]) => text);

  const inserts = new Map<number, readonly Piece[]>();
  if (found.length === 0) {
    const section = checksSection(pieces);
    if (section === null) return null;
    const after = pieces[section.heading + 1];
    inserts.set(section.heading + 1, toPieces(["", ...missing, ...(after === undefined || isBlank(after) ? [] : [""])]));
  } else {
    const firsts = found.filter((line, position) => found.findIndex(({ kind }) => kind === line.kind) === position);
    inserts.set(firsts.at(-1)?.end ?? pieces.length, toPieces(missing));
  }

  const replaced = new Map<number, readonly string[]>();
  const seen = new Set<EvidenceKind>();
  for (const { index, kind, remark } of found) {
    const fresh = runner.evidence.get(kind);
    const noted = remark.trim() !== "";
    if (fresh === undefined) replaced.set(index, noted ? [`- ${remark.trim()}`] : []);
    else replaced.set(index, noted || !seen.has(kind) ? [`${fresh}${remark}`] : []);
    seen.add(kind);
  }
  return [...pieces, undefined].flatMap((piece, index) => {
    const lines = replaced.get(index);
    const own = piece === undefined ? [] : lines === undefined ? [piece] : toPieces(lines);
    return [...(inserts.get(index) ?? []), ...own];
  });
};

type BlockTexts = ReadonlyMap<BlockSummary, string>;

const MIN_SHRUNK_BLOCK_CHARS = 512;

const omittedBlock = (summary: BlockSummary): string =>
  `<details>\n<summary>${summary}</summary>\n\nOmitted to stay within GitHub's PR body size limit.\n\n</details>`;

/** Cuts a block at a line break, closing any code the cut leaves open. */
const shrinkBlock = (summary: BlockSummary, block: string, maxChars: number): string => {
  if (block.length <= maxChars) return block;
  if (maxChars < MIN_SHRUNK_BLOCK_CHARS) return omittedBlock(summary);
  const cut = block.slice(0, maxChars - 64);
  const kept = cut.slice(0, cut.lastIndexOf("\n")).trimEnd();
  let fence: string | null = null;
  for (const line of kept.split("\n")) {
    if (fence === null) fence = fenceOpenedBy(line);
    else if (closesFence(line, fence)) fence = null;
  }
  const shrunk = `${kept}${fence === null ? "" : `\n${fence}`}\n\n… (truncated)\n\n</details>`;
  return shrunk.length <= maxChars ? shrunk : omittedBlock(summary);
};

export interface RefreshRunnerOwnedCopyInput {
  /** The description as it is on the pull request now. */
  readonly liveBody: string;
  /** A complete description the runner generated for the newly approved commit. */
  readonly runnerBody: string;
  readonly maxChars?: number;
}

/**
 * Returns the live description with its runner-owned evidence replaced by that
 * of `runnerBody`. Applying it twice gives the same text. To fit `maxChars` it
 * shortens or drops runner blocks and nothing else, so the result can still be
 * too long when a person's own text is.
 */
export const refreshRunnerOwnedCopy = ({ liveBody, runnerBody, maxChars = GITHUB_PR_BODY_LIMIT }: RefreshRunnerOwnedCopyInput): string => {
  const runner = runnerPartsOf(runnerBody);
  const live = parseBody(liveBody);
  // GitHub's web editor saves CRLF, so added lines follow the line endings that are there.
  const lineEnd = liveBody.includes("\r\n") ? "\r" : "";
  const toPieces = (lines: readonly string[]): readonly Piece[] => lines.map((line) => ({ kind: "text", raw: `${line}${lineEnd}`, inert: false }));

  const refreshed = refreshEvidence(live.pieces, runner, toPieces);
  const pieces = refreshed ?? live.pieces;
  const newChecks = refreshed === null ? withoutOuterBlanks(runner.checksSection) : [];
  const firstBlock = pieces.findIndex((piece) => piece.kind === "block");
  const onlyBlocksFollow = firstBlock >= 0 && pieces.slice(firstBlock).every((piece) => (piece.kind === "block" ? piece.added.length === 0 : isBlank(piece)));

  const render = (blocks: BlockTexts): string => {
    const placed = new Set<BlockSummary>();
    const lines: string[] = [];
    const add = (text: readonly string[]): void => {
      lines.push(...text.map((line) => `${line}${lineEnd}`));
    };
    for (const [index, piece] of pieces.entries()) {
      if (index === firstBlock && onlyBlocksFollow && newChecks.length > 0) add([...newChecks, ""]);
      if (piece.kind === "text") {
        lines.push(piece.raw);
        continue;
      }
      const fresh = placed.has(piece.summary) ? undefined : blocks.get(piece.summary);
      placed.add(piece.summary);
      if (fresh !== undefined) add(fresh.split("\n"));
      if (piece.added.length > 0) {
        if (fresh !== undefined) add([""]);
        lines.push(...piece.added);
      }
    }

    const appended = [
      ...(onlyBlocksFollow || newChecks.length === 0 ? [] : [newChecks]),
      ...BLOCK_SUMMARIES.flatMap((summary) => {
        const fresh = placed.has(summary) ? undefined : blocks.get(summary);
        return fresh === undefined ? [] : [fresh.split("\n")];
      }),
    ];
    if (appended.length > 0) {
      while (lines.length > 0 && plain(lines.at(-1) ?? "") === "") lines.pop();
      const last = lines.pop();
      if (last !== undefined) lines.push(lineEnd === "" || last.endsWith("\r") ? last : `${last}\r`);
      // Text added behind open code or an open comment would become part of it.
      if (live.closer !== null) add([live.closer]);
      for (const text of appended) add([...(lines.length > 0 ? [""] : []), ...text]);
    }
    return lines.join("\n").replace(/\r$/, "");
  };

  const full = render(runner.blocks);
  if (full.length <= maxChars) return full;

  const texts = (choose: (summary: BlockSummary, block: string) => string): BlockTexts =>
    new Map([...runner.blocks].map(([summary, block]) => [summary, choose(summary, block)]));
  /** Gives one block the room that is left when the other one is as given. */
  const fit = (shrinking: BlockSummary, others: (summary: BlockSummary, block: string) => string): BlockTexts => {
    const over = render(texts((summary, block) => (summary === shrinking ? block : others(summary, block)))).length - maxChars;
    return texts((summary, block) =>
      summary === shrinking ? shrinkBlock(summary, block, Math.min(block.length, block.length - over - 16)) : others(summary, block),
    );
  };
  const smaller: readonly (() => BlockTexts)[] = [
    () => fit(REVIEW_RECORD_SUMMARY, (_summary, block) => block),
    () => fit(CHANGED_FILES_DETAILS_SUMMARY, omittedBlock),
    () => texts(omittedBlock),
  ];
  for (const blocks of smaller) {
    const body = render(blocks());
    if (body.length <= maxChars) return body;
  }
  return render(new Map());
};
