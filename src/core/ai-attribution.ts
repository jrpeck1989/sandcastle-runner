/**
 * Removes AI-attribution lines (`🤖 Generated with [Claude Code](...)` footers
 * and `Co-Authored-By:` trailers naming an AI) from model-written pull request
 * copy.
 *
 * Deliberately conservative: only a whole standalone line is ever removed. Prose
 * and bullets mentioning a tool, code blocks, and human co-authors are kept.
 *
 * Pure core module: zero I/O and zero `@ai-hero/sandcastle` imports.
 */

/** Longer lines are prose, and skipping them bounds the matching work. */
const MAX_ATTRIBUTION_LINE_CHARS = 300;

const AI_NAME = [
  String.raw`(?:(?:openai|google|github|anthropic)\s+)?`,
  String.raw`(?:claude|codex|chatgpt|gpt-\d[\w.]*|copilot|cursor|gemini|antigravity|opencode|aider|windsurf|devin ai)`,
  String.raw`(?:[\s-]+(?:code|cli|agent|ai|opus|sonnet|haiku|fable|codex|flash|pro|max|mini|v?\d[\w.]*))*`,
  String.raw`(?:\s*\(\d+[km] context\))?`,
].join("");

/** Product pages that attribution footers link to, whatever the link text says. */
const AI_URL = String.raw`https?:\/\/(?:www\.)?(?:claude\.com\/(?:product\/)?claude-code|claude\.ai\/(?:claude-)?code|(?:docs\.)?anthropic\.com\/(?:[\w-]+\/)*claude-code|(?:openai|chatgpt)\.com\/codex|github\.com\/(?:anthropics\/claude-code|openai\/codex|features\/copilot|google-gemini\/gemini-cli)|cursor\.com|opencode\.ai|devin\.ai|jules\.google(?:\.com)?|antigravity\.google|aider\.chat|windsurf\.com|ampcode\.com)(?:[\/?#][^\s)>]*)?`;

const AI_TARGET = String.raw`(?:${AI_NAME}(?:\s*[(<]${AI_URL}[)>])?|[(<]?${AI_URL}[)>]?)`;

const ATTRIBUTION_RE = new RegExp(
  String.raw`^(?:this (?:pr|pull request)(?: description)? was )?(?:generated|created|written|authored|made|built) (?:with|by|using) ${AI_TARGET}(?:\s*(?:,|&|and|via)\s*${AI_TARGET})?[.!]?$`,
  "i",
);

const CO_AUTHOR_RE = /^co-authored-by: ?([^<>]*?) ?(?:<([^<>\s]+)>)?$/i;
const AI_NAME_RE = new RegExp(`^${AI_NAME}$`, "i");
/** Names a person can also have (Claude, Claude Max), so a non-AI email address decides. */
const PERSONAL_NAME_RE = /^claude(?:\s+(?:max|pro|mini|flash))*$/i;
const AI_EMAIL_RE =
  /^(?:noreply@anthropic\.com|(?:noreply|codex)@openai\.com|cursoragent@cursor\.com|noreply@opencode\.ai|amp@ampcode\.com|(?:\d+\+)?(?:copilot|(?:copilot-swe-agent|claude|codex|chatgpt-codex-connector|cursor|devin-ai-integration|google-labs-jules|gemini-code-assist)\[bot\])@users\.noreply\.github\.com)$/i;

const MARKDOWN_LINK_RE = /\[([^[\]]*)\]\(([^()\s]*)\)/g;
const LEADING_EMOJI_RE = /^(?:(?:\p{Extended_Pictographic}|\u{FE0F}|\u{200D}|:robot(?:_face)?:)\s*)+/u;

/** Drops inline formatting so one pattern covers every way a footer can be decorated. */
const toPlainText = (line: string, linkGroup: "$1" | "$2"): string =>
  line
    .replace(MARKDOWN_LINK_RE, linkGroup)
    .replace(/<\/?(?:sub|sup|em|i|b|strong|small|p|a)(?:\s[^<>]*)?>/gi, "")
    .replace(/[*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const isAttributionFooter = (plain: string): boolean => {
  const text = plain.replace(LEADING_EMOJI_RE, "");
  // A lowercase start with no emoji is the middle of a hard-wrapped sentence.
  return (text !== plain || /^[A-Z]/.test(text)) && ATTRIBUTION_RE.test(text);
};

const isAiCoAuthor = (plain: string): boolean => {
  const match = CO_AUTHOR_RE.exec(plain);
  if (match === null) return false;
  const name = match[1] ?? "";
  const email = match[2];
  if (email !== undefined && AI_EMAIL_RE.test(email)) return true;
  return AI_NAME_RE.test(name) && (email === undefined || !PERSONAL_NAME_RE.test(name));
};

const isAttributionLine = (line: string): boolean => {
  // Four spaces or a tab of indentation is a Markdown code block.
  if (line.length > MAX_ATTRIBUTION_LINE_CHARS || /^(?: {4}| {0,3}\t)/.test(line)) return false;
  const plain = toPlainText(line, "$1");
  return isAttributionFooter(plain) || isAttributionFooter(toPlainText(line, "$2")) || isAiCoAuthor(plain);
};

const FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/;
const RULE_RE = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;

/**
 * Returns `text` without its standalone AI-attribution lines, also dropping a
 * horizontal rule that only separated a footer from the end of its section.
 */
export const stripAiAttribution = (text: string): string => {
  const kept: string[] = [];
  let fence: string | null = null;
  let removedSinceContent = false;
  let removedAny = false;

  const dropDanglingRule = (): void => {
    if (!removedSinceContent) return;
    const last = kept.findLastIndex((line) => line.trim() !== "");
    if (last !== -1 && RULE_RE.test(kept[last] ?? "")) kept.splice(last, 1);
  };

  for (const line of text.split(/\r?\n/)) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fence !== null) {
      const marker = fenceMatch?.[1] ?? "";
      // Only a bare marker of the same kind, at least as long as the opener, closes a fence.
      if (marker.startsWith(fence) && (fenceMatch?.[2] ?? "").trim() === "") fence = null;
    } else if (fenceMatch?.[1] !== undefined) {
      fence = fenceMatch[1];
      removedSinceContent = false;
    } else if (isAttributionLine(line)) {
      removedSinceContent = true;
      removedAny = true;
      continue;
    } else if (line.trim() !== "") {
      if (/^#{1,6}\s/.test(line)) dropDanglingRule();
      removedSinceContent = false;
    }
    kept.push(line);
  }
  dropDanglingRule();
  return removedAny ? kept.join("\n").trim() : text;
};
