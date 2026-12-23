/**
 * Tracker-agnostic dependency graph helpers for queue ordering and preview:
 * building the open-ticket graph from both dependency directions, detecting
 * direction mismatches, finding cycles via Tarjan SCC, and ordering blockers
 * before dependants via Kahn's algorithm. Pure.
 */

export type TicketId = string;

const TICKET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Names git refuses for a branch, although every character in them is allowed. */
const REFUSED_BY_GIT = /\.\.|\.$|\.lock$/;

/** True for a full ticket ID, such as `"250"` or `"ENG-250"`, that is safe in a branch name and a commit trailer. */
export const isValidTicketId = (value: string): boolean => TICKET_ID_PATTERN.test(value) && !REFUSED_BY_GIT.test(value);

/** How people write a ticket ID: a plain issue number gets a `#`, and a prefixed ID stays as it is. */
export const formatTicketId = (ticketId: TicketId): string => (/^[0-9]+$/.test(ticketId) ? `#${ticketId}` : ticketId);

export type TicketState = "open" | "closed";

/** One end of a ticket dependency. `externalScope` is null for the same repo/workspace. */
export interface TicketDependencyRef {
  readonly id: TicketId;
  readonly displayId?: string;
  readonly externalScope: string | null;
  readonly state: TicketState;
}

/** A dependency list read from a tracker, or why it could not be read completely. */
export type DependencyList =
  | { readonly status: "loaded"; readonly items: readonly TicketDependencyRef[] }
  | { readonly status: "missing"; readonly reason: string };

export interface GraphTicket {
  readonly id: TicketId;
  readonly state: TicketState;
  readonly blockedBy: DependencyList;
  readonly blocking: DependencyList;
}

const PURE_INT = /^[0-9]+$/;
const PREFIXED_INT = /^([A-Za-z][A-Za-z0-9_-]*?)-([0-9]+)$/;

/**
 * Deterministic natural comparator for ticket IDs.
 * - Pure positive integers sort numerically (`"2"` < `"10"`).
 * - Prefixed integer keys sort by prefix then number (`"PROJ-2"` < `"PROJ-10"`).
 * - Pure integers sort before non-numeric strings; other strings use lexicographical order.
 */
export const compareTicketIds = (a: TicketId, b: TicketId): number => {
  if (a === b) return 0;
  const aInt = PURE_INT.test(a);
  const bInt = PURE_INT.test(b);
  if (aInt && bInt) return Number(a) - Number(b) || a.localeCompare(b);
  if (aInt !== bInt) return aInt ? -1 : 1;

  const aPrefixed = PREFIXED_INT.exec(a);
  const bPrefixed = PREFIXED_INT.exec(b);
  if (aPrefixed !== null && bPrefixed !== null) {
    const prefixDiff = (aPrefixed[1] ?? "").localeCompare(bPrefixed[1] ?? "");
    if (prefixDiff !== 0) return prefixDiff;
    const numDiff = Number(aPrefixed[2]) - Number(bPrefixed[2]);
    if (numDiff !== 0) return numDiff;
  }

  return a.localeCompare(b);
};

export const sameScopeOpenIds = (list: DependencyList): TicketId[] =>
  list.status === "loaded"
    ? list.items.filter((item) => item.externalScope === null && item.state === "open").map((item) => item.id)
    : [];

const sameScopeIds = (list: DependencyList): Set<TicketId> =>
  new Set(list.status === "loaded" ? list.items.filter((item) => item.externalScope === null).map((item) => item.id) : []);

/**
 * Finds blockers that appear on only one side of a dependency edge.
 * Trackers that store each edge once (such as GitHub native dependencies)
 * should agree in both directions; a mismatch means one read was incomplete.
 */
export const findDirectionMismatches = (byId: ReadonlyMap<TicketId, GraphTicket>): Map<TicketId, TicketId[]> => {
  const mismatches = new Map<TicketId, TicketId[]>();
  const add = (dependant: TicketId, blocker: TicketId): void => {
    const list = mismatches.get(dependant) ?? [];
    if (!list.includes(blocker)) {
      list.push(blocker);
      list.sort(compareTicketIds);
    }
    mismatches.set(dependant, list);
  };

  for (const ticket of byId.values()) {
    if (ticket.state !== "open") continue;
    for (const dependant of sameScopeIds(ticket.blocking)) {
      const other = byId.get(dependant);
      if (other?.blockedBy.status === "loaded" && !sameScopeIds(other.blockedBy).has(ticket.id)) {
        add(dependant, ticket.id);
      }
    }
    for (const blocker of sameScopeIds(ticket.blockedBy)) {
      const other = byId.get(blocker);
      if (other?.state === "open" && other.blocking.status === "loaded" && !sameScopeIds(other.blocking).has(ticket.id)) {
        add(ticket.id, blocker);
      }
    }
  }
  return mismatches;
};

/** Open-ticket dependency edges (`blocker -> dependants`), read from both directions. */
export const buildDependencyGraph = (byId: ReadonlyMap<TicketId, GraphTicket>): Map<TicketId, Set<TicketId>> => {
  const graph = new Map<TicketId, Set<TicketId>>();
  const openIds = [...byId.values()].filter((ticket) => ticket.state === "open").map((ticket) => ticket.id);
  for (const id of openIds) graph.set(id, new Set());
  for (const id of openIds) {
    const ticket = byId.get(id);
    if (ticket === undefined) continue;
    for (const blocker of sameScopeOpenIds(ticket.blockedBy)) {
      graph.get(blocker)?.add(id);
    }
    for (const dependant of sameScopeOpenIds(ticket.blocking)) {
      if (graph.has(dependant)) graph.get(id)?.add(dependant);
    }
  }
  return graph;
};

/** Strongly connected components forming cycles (Tarjan), sorted deterministically. */
export const findDependencyCycles = (graph: ReadonlyMap<TicketId, ReadonlySet<TicketId>>): TicketId[][] => {
  let counter = 0;
  const index = new Map<TicketId, number>();
  const low = new Map<TicketId, number>();
  const stack: TicketId[] = [];
  const onStack = new Set<TicketId>();
  const cycles: TicketId[][] = [];

  const visit = (node: TicketId): void => {
    index.set(node, counter);
    low.set(node, counter);
    counter += 1;
    stack.push(node);
    onStack.add(node);

    for (const next of [...(graph.get(node) ?? [])].sort(compareTicketIds)) {
      if (!index.has(next)) {
        visit(next);
        low.set(node, Math.min(low.get(node) ?? counter, low.get(next) ?? counter));
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node) ?? counter, index.get(next) ?? counter));
      }
    }

    if (low.get(node) !== index.get(node)) return;
    const component: TicketId[] = [];
    for (;;) {
      const member = stack.pop();
      if (member === undefined) break;
      onStack.delete(member);
      component.push(member);
      if (member === node) break;
    }
    if (component.length > 1 || graph.get(node)?.has(node) === true) {
      cycles.push(component.sort(compareTicketIds));
    }
  };

  for (const node of [...graph.keys()].sort(compareTicketIds)) {
    if (!index.has(node)) visit(node);
  }
  return cycles.sort((a, b) => compareTicketIds(a[0] ?? "", b[0] ?? ""));
};

/** Blockers before dependants, lowest ID first among ready tickets; cycle members follow by ID. */
export const topologicalSortTickets = (graph: ReadonlyMap<TicketId, ReadonlySet<TicketId>>): TicketId[] => {
  const indegree = new Map<TicketId, number>([...graph.keys()].map((id) => [id, 0]));
  for (const dependants of graph.values()) {
    for (const dependant of dependants) {
      indegree.set(dependant, (indegree.get(dependant) ?? 0) + 1);
    }
  }
  const ready = [...indegree].filter(([, count]) => count === 0).map(([id]) => id);
  const order: TicketId[] = [];
  while (ready.length > 0) {
    ready.sort(compareTicketIds);
    const node = ready.shift();
    if (node === undefined) break;
    order.push(node);
    for (const dependant of graph.get(node) ?? []) {
      const remaining = (indegree.get(dependant) ?? 0) - 1;
      indegree.set(dependant, remaining);
      if (remaining === 0) ready.push(dependant);
    }
  }
  const placed = new Set(order);
  return [...order, ...[...graph.keys()].filter((id) => !placed.has(id)).sort(compareTicketIds)];
};
