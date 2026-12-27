/**
 * Pure evaluation of `.gitignore` rules for one file, following git: the last
 * matching rule wins, `!` re-includes, a deeper `.gitignore` overrides the root
 * one, and nothing inside an ignored directory can be re-included.
 *
 * Globs follow git's `wildmatch` and are never compiled to a `RegExp`, so no
 * line of a repository's `.gitignore` can crash or stall the caller.
 */

/** Inclusive character code ranges. */
type Ranges = readonly (readonly [number, number])[];

type GlobToken =
  | { readonly kind: "char"; readonly char: string }
  | { readonly kind: "any" }
  | { readonly kind: "set"; readonly negated: boolean; readonly ranges: Ranges }
  /** `*` stays inside one path segment, and `**` as a whole segment crosses them. */
  | { readonly kind: "star"; readonly crossesSlash: boolean }
  /** Precedes the tokens of a `**` segment and its slash, which together may also match nothing at all. */
  | { readonly kind: "optional-segments" };

type Glob = readonly GlobToken[];

interface IgnoreRule {
  readonly negated: boolean;
  readonly directoryOnly: boolean;
  /** Matched against the whole path instead of only the last segment. */
  readonly anchored: boolean;
  readonly glob: Glob;
}

const codes = (from: string, to: string = from): readonly [number, number] => [from.charCodeAt(0), to.charCodeAt(0)];

const LOWER = codes("a", "z");
const UPPER = codes("A", "Z");
const DIGIT = codes("0", "9");
const POSIX_CLASSES: ReadonlyMap<string, Ranges> = new Map<string, Ranges>([
  ["alnum", [LOWER, UPPER, DIGIT]],
  ["alpha", [LOWER, UPPER]],
  ["blank", [codes(" "), codes("\t")]],
  ["cntrl", [[0x00, 0x1f], [0x7f, 0x7f]]],
  ["digit", [DIGIT]],
  ["graph", [codes("!", "~")]],
  ["lower", [LOWER]],
  ["print", [codes(" ", "~")]],
  ["punct", [codes("!", "/"), codes(":", "@"), codes("[", "`"), codes("{", "~")]],
  ["space", [codes(" "), codes("\t"), codes("\n"), codes("\r")]],
  ["upper", [UPPER]],
  ["xdigit", [DIGIT, codes("a", "f"), codes("A", "F")]],
]);

/** Parses the `[...]` that opens at `start`, or returns null when git calls it malformed. */
const parseSet = (glob: string, start: number): { readonly token: GlobToken; readonly end: number } | null => {
  let at = start + 1;
  const negated = glob[at] === "!" || glob[at] === "^";
  if (negated) at += 1;

  const ranges: (readonly [number, number])[] = [];
  // The character a following `-` would start a range from.
  let previous: string | null = null;
  // The next `]`, remembered so that repeated `[:` never scan the same text twice.
  let nextClose = -1;

  // A `]` in first place is a member, not the end.
  for (let first = true; first || glob[at] !== "]"; first = false) {
    let char = glob[at];
    if (char === undefined) return null;
    const next = glob[at + 1];
    if (char === "-" && previous !== null && next !== undefined && next !== "]") {
      at += next === "\\" ? 2 : 1;
      char = glob[at];
      if (char === undefined) return null;
      ranges.push(codes(previous, char));
      previous = null;
    } else if (char === "[" && next === ":") {
      const nameStart = at + 2;
      if (nextClose < nameStart) nextClose = glob.indexOf("]", nameStart);
      if (nextClose < 0) return null;
      if (nextClose > nameStart && glob[nextClose - 1] === ":") {
        const members = POSIX_CLASSES.get(glob.slice(nameStart, nextClose - 1));
        if (members === undefined) return null;
        ranges.push(...members);
        previous = null;
        at = nextClose;
      } else {
        ranges.push(codes(char));
        previous = char;
      }
    } else {
      if (char === "\\") {
        at += 1;
        char = glob[at];
        if (char === undefined) return null;
      }
      ranges.push(codes(char));
      previous = char;
    }
    at += 1;
  }
  return { token: { kind: "set", negated, ranges }, end: at + 1 };
};

/** Parses a glob, or returns null when it is malformed. Git never matches a malformed glob. */
const parseGlob = (glob: string): Glob | null => {
  const tokens: GlobToken[] = [];
  // Git compares the text before the first special character literally and starts its glob matching
  // after it, so a `**` there counts as the start of a segment, as in `foo**`.
  const literalLength = glob.search(/[*?[\\]/);
  let at = 0;
  while (at < glob.length) {
    const char = glob.charAt(at);
    if (char === "*") {
      const start = at;
      while (glob[at] === "*") at += 1;
      const startsSegment = start === 0 || start === literalLength || glob[start - 1] === "/";
      const endsSegment = at === glob.length || glob[at] === "/" || glob.startsWith("\\/", at);
      const crossesSlash = at - start > 1 && startsSegment && endsSegment;
      if (crossesSlash && glob[at] === "/") tokens.push({ kind: "optional-segments" });
      tokens.push({ kind: "star", crossesSlash });
    } else if (char === "?") {
      tokens.push({ kind: "any" });
      at += 1;
    } else if (char === "[") {
      const set = parseSet(glob, at);
      if (set === null) return null;
      tokens.push(set.token);
      at = set.end;
    } else {
      if (char === "\\") at += 1;
      const literal = glob[at];
      if (literal === undefined) return null;
      tokens.push({ kind: "char", char: literal });
      at += 1;
    }
  }
  return tokens;
};

const consumes = (token: GlobToken, char: string): boolean => {
  if (token.kind === "char") return token.char === char;
  if (token.kind === "star") return token.crossesSlash || char !== "/";
  if (char === "/" || token.kind === "optional-segments") return false;
  if (token.kind === "any") return true;
  const code = char.charCodeAt(0);
  return token.ranges.some(([from, to]) => code >= from && code <= to) !== token.negated;
};

/**
 * Tracks every position in the glob that the text read so far can reach, so the
 * work is at most glob length times text length for any glob.
 */
const matchesGlob = (glob: Glob, text: string): boolean => {
  /** Adds the positions reachable without reading any text. */
  const expand = (positions: Uint8Array): void => {
    glob.forEach((token, index) => {
      if (positions[index] !== 1 || (token.kind !== "star" && token.kind !== "optional-segments")) return;
      positions[index + 1] = 1;
      if (token.kind === "optional-segments") positions[index + 3] = 1;
    });
  };

  let reached = new Uint8Array(glob.length + 1);
  reached[0] = 1;
  expand(reached);
  for (const char of text) {
    const next = new Uint8Array(glob.length + 1);
    glob.forEach((token, index) => {
      if (reached[index] === 1 && consumes(token, char)) next[token.kind === "star" ? index : index + 1] = 1;
    });
    expand(next);
    reached = next;
  }
  return reached[glob.length] === 1;
};

/** Drops trailing spaces as git does: a space stays when a backslash escapes it, but not when that backslash is escaped itself. */
const trimTrailingSpaces = (line: string): string => {
  let end = line.length;
  while (line[end - 1] === " ") end -= 1;
  let backslashes = 0;
  while (line[end - 1 - backslashes] === "\\") backslashes += 1;
  return line.slice(0, backslashes % 2 === 1 ? end + 1 : end);
};

const parseRule = (line: string): IgnoreRule | null => {
  let pattern = trimTrailingSpaces(line.endsWith("\r") ? line.slice(0, -1) : line);
  if (pattern === "" || pattern.startsWith("#")) return null;
  const negated = pattern.startsWith("!");
  if (negated) pattern = pattern.slice(1);
  const directoryOnly = pattern.endsWith("/");
  if (directoryOnly) pattern = pattern.slice(0, -1);
  const anchored = pattern.includes("/");
  if (pattern.startsWith("/")) pattern = pattern.slice(1);
  if (pattern === "") return null;
  const glob = parseGlob(pattern);
  return glob === null ? null : { negated, directoryOnly, anchored, glob };
};

/** What the last matching rule says about `path`, or null when no rule matches. */
const verdictFor = (content: string | undefined, path: string, isDirectory: boolean): "ignored" | "included" | null => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const last = (content ?? "")
    .split("\n")
    .map(parseRule)
    .findLast(
      (rule) => rule !== null && (isDirectory || !rule.directoryOnly) && matchesGlob(rule.glob, rule.anchored ? path : name),
    );
  if (last === undefined || last === null) return null;
  return last.negated ? "included" : "ignored";
};

/**
 * Whether git ignores `<directory>/<file>`, given the contents of the root
 * `.gitignore` and of `<directory>/.gitignore`. `directory` is a single
 * top-level directory name. Both names must be ASCII.
 */
export const isIgnoredInDirectory = (
  directory: string,
  file: string,
  rootGitignore: string | undefined,
  directoryGitignore: string | undefined,
): boolean => {
  if (verdictFor(rootGitignore, directory, true) === "ignored") return true;
  const verdict = verdictFor(directoryGitignore, file, false) ?? verdictFor(rootGitignore, `${directory}/${file}`, false);
  return verdict === "ignored";
};
