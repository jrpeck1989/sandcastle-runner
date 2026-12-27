/**
 * Pure evaluation of `.gitignore` rules for one file, following git: the last
 * matching rule wins, `!` re-includes, a deeper `.gitignore` overrides the root
 * one, and nothing inside an ignored directory can be re-included.
 */

interface IgnoreRule {
  readonly negated: boolean;
  readonly directoryOnly: boolean;
  /** Matched against the whole path instead of only the last segment. */
  readonly anchored: boolean;
  readonly regex: RegExp;
}

const escapeLiteral = (char: string): string => char.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

const globToRegex = (glob: string): RegExp | null => {
  let source = "";
  let rest = glob;
  const take = (length: number, regex: string): void => {
    source += regex;
    rest = rest.slice(length);
  };
  while (rest !== "") {
    const atSegmentStart = source === "" || source.endsWith("/");
    const charClass = /^\[([!^]?)(\]?[^\]]*)\]/.exec(rest);
    if (atSegmentStart && rest.startsWith("**/")) take(3, "(?:.*\\/)?");
    else if (atSegmentStart && rest === "**") take(2, ".+");
    else if (rest.startsWith("*")) take(/^\*+/.exec(rest)?.[0].length ?? 1, "[^/]*");
    else if (rest.startsWith("?")) take(1, "[^/]");
    else if (charClass !== null) {
      const members = (charClass[2] ?? "").replace(/[\\\][^]/g, "\\$&");
      take(charClass[0].length, charClass[1] === "" ? `[${members}]` : `[^/${members}]`);
    } else if (rest.startsWith("\\") && rest.length > 1) take(2, escapeLiteral(rest.charAt(1)));
    else take(1, escapeLiteral(rest.charAt(0)));
  }
  try {
    return new RegExp(`^${source}$`);
  } catch {
    // Git never matches a malformed pattern either.
    return null;
  }
};

const parseRule = (line: string): IgnoreRule | null => {
  // Git drops trailing spaces unless they are escaped, and keeps leading ones.
  let pattern = line.replace(/\r$/, "").replace(/(?<!\\) +$/, "");
  if (pattern === "" || pattern.startsWith("#")) return null;
  const negated = pattern.startsWith("!");
  if (negated) pattern = pattern.slice(1);
  const directoryOnly = pattern.endsWith("/");
  if (directoryOnly) pattern = pattern.slice(0, -1);
  const anchored = pattern.includes("/");
  if (pattern.startsWith("/")) pattern = pattern.slice(1);
  if (pattern === "") return null;
  const regex = globToRegex(pattern);
  return regex === null ? null : { negated, directoryOnly, anchored, regex };
};

/** What the last matching rule says about `path`, or null when no rule matches. */
const verdictFor = (content: string | undefined, path: string, isDirectory: boolean): "ignored" | "included" | null => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const last = (content ?? "")
    .split("\n")
    .map(parseRule)
    .findLast(
      (rule) => rule !== null && (isDirectory || !rule.directoryOnly) && rule.regex.test(rule.anchored ? path : name),
    );
  if (last === undefined || last === null) return null;
  return last.negated ? "included" : "ignored";
};

/**
 * Whether git ignores `<directory>/<file>`, given the contents of the root
 * `.gitignore` and of `<directory>/.gitignore`. `directory` is a single
 * top-level directory name.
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
