import { describe, expect, it } from "vitest";
import {
  buildDependencyGraph,
  compareTicketIds,
  findDependencyCycles,
  findDirectionMismatches,
  topologicalSortTickets,
  type DependencyList,
  type GraphTicket,
  type TicketDependencyRef,
} from "../src/core/dependency-graph.ts";

const loaded = (...items: TicketDependencyRef[]): DependencyList => ({ status: "loaded", items });
const missing = (reason: string): DependencyList => ({ status: "missing", reason });
const openRef = (id: string, externalScope: string | null = null): TicketDependencyRef => ({
  id,
  externalScope,
  state: "open",
});
const closedRef = (id: string, externalScope: string | null = null): TicketDependencyRef => ({
  id,
  externalScope,
  state: "closed",
});

const ticket = (
  id: string,
  blockedBy: DependencyList = loaded(),
  blocking: DependencyList = loaded(),
  state: "open" | "closed" = "open",
): GraphTicket => ({
  id,
  state,
  blockedBy,
  blocking,
});

describe("compareTicketIds", () => {
  it("orders numeric IDs naturally and prefixed alphanumeric IDs by prefix then number", () => {
    expect(["10", "2", "1", "20"].sort(compareTicketIds)).toEqual(["1", "2", "10", "20"]);
    expect(["PROJ-10", "PROJ-2", "ENG-5", "PROJ-1"].sort(compareTicketIds)).toEqual([
      "ENG-5",
      "PROJ-1",
      "PROJ-2",
      "PROJ-10",
    ]);
  });
});

describe("dependency graph ordering and cycle detection", () => {
  it("places blockers before dependants and breaks ties by lowest ticket ID", () => {
    const tickets = new Map<string, GraphTicket>([
      ["10", ticket("10", loaded(openRef("20")), loaded())],
      ["20", ticket("20", loaded(), loaded(openRef("10")))],
      ["5", ticket("5", loaded(), loaded())],
    ]);

    const graph = buildDependencyGraph(tickets);
    expect(findDependencyCycles(graph)).toEqual([]);
    expect(topologicalSortTickets(graph)).toEqual(["5", "20", "10"]);
  });

  it("ignores closed blockers and external-scope blockers when building the open graph", () => {
    const tickets = new Map<string, GraphTicket>([
      ["1", ticket("1", loaded(closedRef("2"), openRef("99", "other-org/other-repo")), loaded())],
      ["2", ticket("2", loaded(), loaded(openRef("1")), "closed")],
    ]);

    const graph = buildDependencyGraph(tickets);
    expect([...graph.keys()]).toEqual(["1"]);
    expect([...(graph.get("1") ?? [])]).toEqual([]);
  });

  it("detects 2-node, 3-node, and self-loop cycles deterministically", () => {
    const tickets = new Map<string, GraphTicket>([
      ["1", ticket("1", loaded(openRef("2")), loaded(openRef("2")))],
      ["2", ticket("2", loaded(openRef("1")), loaded(openRef("1")))],
      ["3", ticket("3", loaded(openRef("3")), loaded(openRef("3")))],
      ["4", ticket("4", loaded(), loaded())],
    ]);

    const graph = buildDependencyGraph(tickets);
    expect(findDependencyCycles(graph)).toEqual([["1", "2"], ["3"]]);
    expect(topologicalSortTickets(graph)).toEqual(["4", "1", "2", "3"]);
  });

  it("detects direction mismatches when blockedBy and blocking disagree", () => {
    const tickets = new Map<string, GraphTicket>([
      // 1 says it is blocked by 2, but 2 does not list 1 under blocking.
      ["1", ticket("1", loaded(openRef("2")), loaded())],
      ["2", ticket("2", loaded(), loaded())],
      // 3 says it is blocking 4, but 4 does not list 3 under blockedBy.
      ["3", ticket("3", loaded(), loaded(openRef("4")))],
      ["4", ticket("4", loaded(), loaded())],
      // 5 has missing blocking list, so mismatch cannot be claimed against 6.
      ["5", ticket("5", loaded(), missing("HTTP 500"))],
      ["6", ticket("6", loaded(openRef("5")), loaded())],
    ]);

    const mismatches = findDirectionMismatches(tickets);
    expect(mismatches.get("1")).toEqual(["2"]);
    expect(mismatches.get("4")).toEqual(["3"]);
    expect(mismatches.has("6")).toBe(false);
  });
});
