/**
 * Pure parser and serializer for local markdown ticket files.
 *
 * Supports lightweight YAML frontmatter (id, displayId, title, state, labels,
 * parent/parentId, subIssueCount, blockedBy, blocking, branch/branchName,
 * branchSha, url), Markdown body, and structured or heading-based comments
 * under `## Comments` / `## Handover` with zero external dependencies and zero I/O.
 */
import type { TicketId, TicketState } from "./dependency-graph.ts";
import type { TicketComment } from "./issue-tracker.ts";
import { isRecord } from "./primitives.ts";

export interface ParsedMarkdownTicket {
  readonly id: TicketId;
  readonly displayId: string;
  readonly title: string;
  readonly state: TicketState;
  readonly labels: readonly string[];
  readonly parentId: TicketId | null;
  readonly explicitSubIssueCount: number | null;
  readonly blockedBy: readonly TicketId[];
  /** Non-null only when the file explicitly declared a `blocking` list. */
  readonly explicitBlocking: readonly TicketId[] | null;
  readonly branchName: string | null;
  readonly branchSha: string | null;
  readonly url: string | null;
  readonly body: string;
  readonly comments: readonly TicketComment[];
}

const FRONTMATTER_BOUNDARY = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const COMMENTS_HEADING = /^##\s+(?:Comments|Handover|Handovers)\s*$/m;
const STRUCTURED_COMMENT_TAG = /^<!--\s*sandcastle-comment\s+(\{[\s\S]*?\})\s*-->$/;
const HEADING_COMMENT = /^###\s+(.+?)(?:\s+\(([^)]+)\))?\s*$/;

const stripQuotes = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === "string") return parsed;
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replaceAll("''", "'");
    }
  }
  return trimmed;
};

const parseInlineArray = (raw: string): string[] => {
  const inner = raw.slice(1, -1).trim();
  if (inner === "") return [];
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === undefined) continue;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && i + 1 < inner.length) {
        current += ch + (inner[i + 1] ?? "");
        i += 1;
      } else if (ch === quote) {
        current += ch;
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ",") {
      const cleaned = stripQuotes(current);
      if (cleaned !== "") items.push(cleaned);
      current = "";
    } else {
      current += ch;
    }
  }
  const tail = stripQuotes(current);
  if (tail !== "") items.push(tail);
  return items;
};

type FrontmatterValue = string | readonly string[];

const parseFrontmatter = (block: string): Record<string, FrontmatterValue> => {
  const fields: Record<string, FrontmatterValue> = {};
  const lines = block.split(/\r?\n/);
  let activeListKey: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    if (activeListKey !== null && /^\s+-\s+/.test(rawLine)) {
      const item = stripQuotes(rawLine.replace(/^\s+-\s+/, ""));
      const existing = fields[activeListKey];
      const list: string[] = typeof existing === "string" || existing === undefined ? [] : [...existing];
      if (item !== "") list.push(item);
      fields[activeListKey] = list;
      continue;
    }

    const keyMatch = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(rawLine);
    if (keyMatch?.[1] === undefined) {
      activeListKey = null;
      continue;
    }
    const key = keyMatch[1];
    const rest = (keyMatch[2] ?? "").trim();
    if (rest === "") {
      fields[key] = [];
      activeListKey = key;
    } else if (rest.startsWith("[") && rest.endsWith("]")) {
      fields[key] = parseInlineArray(rest);
      activeListKey = null;
    } else {
      fields[key] = stripQuotes(rest);
      activeListKey = null;
    }
  }
  return fields;
};

const readScalar = (fields: Readonly<Record<string, FrontmatterValue>>, ...keys: string[]): string | null => {
  for (const key of keys) {
    const value = fields[key];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
      return trimmed;
    }
  }
  return null;
};

const readList = (fields: Readonly<Record<string, FrontmatterValue>>, ...keys: string[]): string[] | null => {
  for (const key of keys) {
    if (!(key in fields)) continue;
    const value = fields[key];
    if (value === undefined) continue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed === "" || trimmed === "null" || trimmed === "~") return [];
      return trimmed
        .split(",")
        .map((item) => stripQuotes(item))
        .filter((item) => item !== "");
    }
    return value.map((item) => item.trim()).filter((item) => item !== "");
  }
  return null;
};

const normalizeTicketRef = (raw: string): TicketId => {
  const trimmed = raw.trim();
  const numeric = /^#([1-9]\d{0,8})$/.exec(trimmed);
  return numeric?.[1] ?? trimmed;
};

const parseCommentsSection = (section: string): TicketComment[] => {
  const comments: TicketComment[] = [];
  const lines = section.split(/\r?\n/);

  interface DraftComment {
    id?: string;
    author: string;
    authorIsBot: boolean;
    association: string;
    createdAt: string;
    bodyLines: string[];
  }
  let current: DraftComment | null = null;

  const flush = (): void => {
    if (current === null) return;
    const body = current.bodyLines.join("\n").trim();
    if (body !== "") {
      comments.push({
        ...(current.id !== undefined ? { id: current.id } : {}),
        author: current.author,
        authorIsBot: current.authorIsBot,
        association: current.association,
        body,
        createdAt: current.createdAt,
      });
    }
    current = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const tagMatch = STRUCTURED_COMMENT_TAG.exec(trimmed);
    if (tagMatch?.[1] !== undefined) {
      flush();
      try {
        const parsed: unknown = JSON.parse(tagMatch[1]);
        if (isRecord(parsed)) {
          const id = typeof parsed.id === "string" && parsed.id !== "" ? parsed.id : undefined;
          current = {
            ...(id !== undefined ? { id } : {}),
            author: typeof parsed.author === "string" && parsed.author !== "" ? parsed.author : "local-user",
            authorIsBot: parsed.authorIsBot === true,
            association: typeof parsed.association === "string" && parsed.association !== "" ? parsed.association : "OWNER",
            createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
            bodyLines: [],
          };
          continue;
        }
      } catch {
        // Treat malformed tag as regular content below.
      }
    }

    const headingMatch = HEADING_COMMENT.exec(trimmed);
    if (headingMatch?.[1] !== undefined) {
      flush();
      current = {
        author: headingMatch[1].trim(),
        authorIsBot: false,
        association: "OWNER",
        createdAt: headingMatch[2]?.trim() ?? "",
        bodyLines: [],
      };
      continue;
    }

    if (current !== null) {
      current.bodyLines.push(line);
    }
  }
  flush();
  return comments;
};

const splitBodyAndComments = (markdown: string): { readonly body: string; readonly comments: readonly TicketComment[] } => {
  const match = COMMENTS_HEADING.exec(markdown);
  if (match === null) {
    return { body: markdown.trim(), comments: [] };
  }
  const body = markdown.slice(0, match.index).trim();
  const afterHeading = markdown.slice(match.index + match[0].length);
  return { body, comments: parseCommentsSection(afterHeading) };
};

const stemOfFileName = (fileName: string): string => fileName.replace(/\.md$/i, "");

const firstHeadingOf = (body: string): string | null => {
  const match = /^#\s+(.+)$/m.exec(body);
  return match?.[1]?.trim() ?? null;
};

/**
 * Parses a local markdown ticket file. Returns `null` for non-ticket documentation
 * files (such as `README.md`) that do not begin with YAML frontmatter.
 */
export const parseMarkdownTicket = (fileName: string, rawContent: string): ParsedMarkdownTicket | null => {
  const fmMatch = FRONTMATTER_BOUNDARY.exec(rawContent);
  if (fmMatch === null) {
    if (/^readme\.md$/i.test(fileName)) return null;
    return null;
  }

  const fields = parseFrontmatter(fmMatch[1] ?? "");
  const rest = rawContent.slice(fmMatch[0].length);
  const { body, comments } = splitBodyAndComments(rest);

  const rawId = readScalar(fields, "id") ?? stemOfFileName(fileName);
  const id = normalizeTicketRef(rawId);
  const defaultDisplay = /^[0-9]+$/.test(id) ? `#${id}` : id;
  const displayId = readScalar(fields, "displayId") ?? defaultDisplay;
  const title = readScalar(fields, "title") ?? firstHeadingOf(body) ?? id;

  const rawState = (readScalar(fields, "state", "status") ?? "open").toLowerCase();
  const state: TicketState = rawState === "closed" || rawState === "done" || rawState === "completed" ? "closed" : "open";

  const labels = readList(fields, "labels") ?? [];
  const rawParent = readScalar(fields, "parent", "parentId");
  const parentId = rawParent === null ? null : normalizeTicketRef(rawParent);

  const rawSubCount = readScalar(fields, "subIssueCount", "sub_issue_count");
  const parsedSubCount = rawSubCount !== null && /^\d+$/.test(rawSubCount) ? Number(rawSubCount) : null;

  const blockedBy = (readList(fields, "blockedBy", "blocked_by") ?? []).map(normalizeTicketRef);
  const rawBlocking = readList(fields, "blocking");
  const explicitBlocking = rawBlocking === null ? null : rawBlocking.map(normalizeTicketRef);

  const branchName = readScalar(fields, "branch", "branchName");
  const branchSha = readScalar(fields, "branchSha", "branch_sha");
  const url = readScalar(fields, "url");

  return {
    id,
    displayId,
    title,
    state,
    labels,
    parentId,
    explicitSubIssueCount: parsedSubCount,
    blockedBy,
    explicitBlocking,
    branchName,
    branchSha,
    url,
    body,
    comments,
  };
};

const formatYamlScalar = (value: string): string => {
  if (/[:#[\]{},"'&*?|>!%@`]|^\s|\s$/.test(value)) {
    return JSON.stringify(value);
  }
  return value;
};

const formatLabelsField = (labels: readonly string[]): string[] => {
  if (labels.length === 0) return ["labels: []"];
  return ["labels:", ...labels.map((label) => `  - ${formatYamlScalar(label)}`)];
};

/**
 * Pure updater that replaces only the `labels` field in YAML frontmatter while
 * leaving all other frontmatter fields, Markdown body, and comments untouched.
 */
export const updateMarkdownTicketLabels = (rawContent: string, nextLabels: readonly string[]): string => {
  const fmMatch = FRONTMATTER_BOUNDARY.exec(rawContent);
  if (fmMatch === null) {
    throw new Error("Cannot update labels: markdown ticket is missing YAML frontmatter.");
  }
  const eol = rawContent.includes("\r\n") ? "\r\n" : "\n";
  const fmBlock = fmMatch[1] ?? "";
  const rest = rawContent.slice(fmMatch[0].length);
  const lines = fmBlock.split(/\r?\n/);

  const updatedLines: string[] = [];
  let replaced = false;
  let skippingListItems = false;

  for (const line of lines) {
    if (skippingListItems) {
      if (/^\s+-\s+/.test(line)) {
        continue;
      }
      skippingListItems = false;
    }
    if (/^labels\s*:/.test(line)) {
      updatedLines.push(...formatLabelsField(nextLabels));
      replaced = true;
      const afterColon = line.replace(/^labels\s*:/, "").trim();
      if (afterColon === "") {
        skippingListItems = true;
      }
      continue;
    }
    updatedLines.push(line);
  }

  if (!replaced) {
    updatedLines.push(...formatLabelsField(nextLabels));
  }

  return `---${eol}${updatedLines.join(eol)}${eol}---${eol}${rest}`;
};

/**
 * Pure updater that appends a structured comment/handover entry under `## Comments`
 * without disturbing frontmatter or existing body text.
 */
export const appendMarkdownHandoverComment = (
  rawContent: string,
  comment: {
    readonly id: string;
    readonly author: string;
    readonly authorIsBot: boolean;
    readonly association: string;
    readonly body: string;
    readonly createdAt: string;
  },
): string => {
  const eol = rawContent.includes("\r\n") ? "\r\n" : "\n";
  const meta = JSON.stringify({
    id: comment.id,
    author: comment.author,
    authorIsBot: comment.authorIsBot,
    association: comment.association,
    createdAt: comment.createdAt,
  });
  const entry = `<!-- sandcastle-comment ${meta} -->${eol}${comment.body.trim()}${eol}`;

  const trimmedEnd = rawContent.replace(/\s+$/, "");
  if (COMMENTS_HEADING.test(rawContent)) {
    return `${trimmedEnd}${eol}${eol}${entry}`;
  }
  return `${trimmedEnd}${eol}${eol}## Comments${eol}${eol}${entry}`;
};
