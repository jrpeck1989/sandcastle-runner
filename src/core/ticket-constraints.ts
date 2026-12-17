/**
 * Parses the optional `## Factory constraints` section of a ticket body.
 * Currently supports `- Requires merge: #<ticket>` (or `<KEY>-<num>`), which
 * requires a native blocker to land on the default branch before this ticket
 * can start. Pure.
 */
import { compareTicketIds, type TicketId } from "./dependency-graph.ts";

export interface TicketConstraints {
  /** Blockers that must merge to the default branch, sorted deterministically. */
  readonly requiresMerge: readonly TicketId[];
  /** Lines in the section that could not be understood. Any error pauses the ticket. */
  readonly errors: readonly string[];
}

const HEADING = /^##\s+Factory constraints\s*$/i;
const NEXT_HEADING = /^#{1,2}\s/;
const REQUIRES_MERGE = /^[-*]\s+Requires merge:\s*(.+)$/i;
const TICKET_REF = /^(?:#([1-9]\d{0,8})|([A-Za-z][A-Za-z0-9_-]{0,31}-[1-9]\d{0,8}))$/;

const parseTicketRefList = (raw: string): TicketId[] | null => {
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length === 0) return null;
  const ids: TicketId[] = [];
  for (const part of parts) {
    const match = TICKET_REF.exec(part);
    if (match === null) return null;
    const id = match[1] ?? match[2];
    if (id === undefined) return null;
    ids.push(id);
  }
  return ids;
};

export const parseTicketConstraints = (body: string): TicketConstraints => {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const requiresMerge = new Set<TicketId>();
  const errors: string[] = [];
  let inSection = false;
  let inFence = false;
  let sections = 0;

  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (HEADING.test(line)) {
      inSection = true;
      sections += 1;
      continue;
    }
    if (inSection && NEXT_HEADING.test(line)) inSection = false;
    if (!inSection || line === "" || line.startsWith("<!--")) continue;

    const match = REQUIRES_MERGE.exec(line);
    const listText = match?.[1]?.trim() ?? "";
    const parsed = match === null ? null : parseTicketRefList(listText);
    if (parsed === null) {
      errors.push(`unrecognised constraint "${line}"; use "- Requires merge: #<ticket>"`);
      continue;
    }
    for (const id of parsed) requiresMerge.add(id);
  }

  if (sections > 1) errors.push("more than one Factory constraints section");
  return { requiresMerge: [...requiresMerge].sort(compareTicketIds), errors };
};
