import { describe, expect, it } from "vitest";
import { createReadOnlyGitHubIssueTracker } from "../src/adapters/github-issues-tracker.ts";
import { createGitHubPullEvidenceReader } from "../src/adapters/github-pull-evidence.ts";
import { createGitHubStackRegistrar } from "../src/adapters/github-stacks.ts";
import { DEFAULT_QUEUE_POLICY, type QueuePolicy } from "../src/core/issue-tracker.ts";
import { syncNativeStacks } from "../src/core/native-stacks.ts";
import { createFakeGitHub, TEST_MAIN_SHA, TEST_REPO, type FixturePull } from "./helpers/fake-github.ts";

const sha = (digit: number): string => String(digit).repeat(40);

/** PRs #101, #102, ... for tickets 1, 2, ..., each based on the one before it. */
const chain = (firstTicket: number, length: number): FixturePull[] =>
  Array.from({ length }, (_, index) => {
    const issue = firstTicket + index;
    return {
      number: 100 + issue,
      issue,
      headSha: sha(issue),
      baseRef: index === 0 ? "main" : `factory/issue-${issue - 1}`,
      baseSha: index === 0 ? TEST_MAIN_SHA : sha(issue - 1),
    };
  });

const setup = (pulls: readonly FixturePull[], overrides: Partial<QueuePolicy> = {}) => {
  const fake = createFakeGitHub([], { pulls });
  const policy: QueuePolicy = { ...DEFAULT_QUEUE_POLICY, stackMode: "github-native", ...overrides };
  const tracker = createReadOnlyGitHubIssueTracker({ repo: TEST_REPO, get: fake.client.get, policy });
  const registrar = createGitHubStackRegistrar({ repo: TEST_REPO, client: fake.client });
  const sync = async () => syncNativeStacks({ registrar, snapshot: await tracker.readQueueSnapshot() });
  return { fake, sync };
};

describe("registering runner PRs as GitHub Native Stacks", () => {
  it("registers a chain of PRs bottom to top, and never registers a lone PR because GitHub needs two", async () => {
    const { fake, sync } = setup([...chain(1, 3), ...chain(7, 1)]);

    expect(await sync()).toEqual([{ status: "created", stackNumber: 1, pulls: [101, 102, 103] }]);
    expect(fake.stackMembers()).toEqual([{ number: 1, pulls: [101, 102, 103] }]);
  });

  it("is idempotent: a second pass reuses the stack and writes nothing", async () => {
    const { fake, sync } = setup(chain(1, 2));
    await sync();
    const writes = fake.mutations.length;

    expect(await sync()).toEqual([{ status: "reused", stackNumber: 1, pulls: [101, 102] }]);
    expect(fake.mutations.length).toBe(writes);
  });

  it("appends a new tip to the stack that already holds its parents", async () => {
    const { fake, sync } = setup(chain(1, 2));
    await sync();
    await fake.client.request("POST", `https://api.github.com/repos/${TEST_REPO}/pulls`, {
      title: "Third layer",
      head: "factory/issue-3",
      base: "factory/issue-2",
    });

    expect(await sync()).toEqual([{ status: "extended", stackNumber: 1, pulls: [101, 102, 103] }]);
    expect(fake.stackMembers()).toEqual([{ number: 1, pulls: [101, 102, 103] }]);
  });

  it("keeps using the same stack after its bottom PR merges", async () => {
    const { fake, sync } = setup(chain(1, 3));
    await sync();
    fake.markMerged(101);
    await fake.client.request("PATCH", `https://api.github.com/repos/${TEST_REPO}/pulls/102`, { base: "main" });

    expect(await sync()).toEqual([{ status: "reused", stackNumber: 1, pulls: [102, 103] }]);
  });

  it("refuses a chain longer than maxPullsPerStack without touching GitHub", async () => {
    const { fake, sync } = setup(chain(1, 3), { maxPullsPerStack: 2 });

    expect(await sync()).toMatchObject([{ status: "refused", code: "max-pulls-per-stack-reached", pulls: [101, 102, 103] }]);
    expect(fake.mutations).toEqual([]);
  });

  it("registers only the oldest maxStacks stacks, counting a lone PR as a stack", async () => {
    const { fake, sync } = setup([...chain(1, 1), ...chain(3, 2), ...chain(6, 2)], { maxStacks: 2 });

    expect(await sync()).toMatchObject([
      { status: "created", pulls: [103, 104] },
      { status: "refused", code: "max-stacks-reached", pulls: [106, 107] },
    ]);
    expect(fake.stackMembers()).toEqual([{ number: 1, pulls: [103, 104] }]);
  });

  it("leaves a stack alone when GitHub's order differs from the PR bases", async () => {
    const { fake, sync } = setup([
      ...chain(1, 2),
      { number: 50, issue: 9, branchPrefix: "person/", headSha: sha(9), baseRef: "factory/issue-1", baseSha: sha(1) },
    ]);
    // A person stacked their own PR directly on top of PR #101.
    await fake.client.request("POST", `https://api.github.com/repos/${TEST_REPO}/stacks`, { pull_requests: [101, 50] });

    expect(await sync()).toMatchObject([{ status: "refused", code: "stack-mismatch" }]);
    expect(fake.stackMembers()).toEqual([{ number: 1, pulls: [101, 50] }]);
  });

  it("registers PRs for a tracker whose scope is a team key, but none from a fork", async () => {
    const layers = chain(1, 3).map((layer) => ({ ...layer, branchPrefix: "factory/issue-ENG-" }));
    const pulls = layers.map((layer, index) => ({
      ...layer,
      ...(index === 0 ? {} : { baseRef: `factory/issue-ENG-${String(index)}` }),
      ...(index === 2 ? { headRepo: "somebody/example-repo" } : {}),
    }));
    const fake = createFakeGitHub([], { pulls });
    const policy: QueuePolicy = { ...DEFAULT_QUEUE_POLICY, stackMode: "github-native" };
    const evidence = await createGitHubPullEvidenceReader({ repo: TEST_REPO, get: fake.client.get })(policy);
    const registrar = createGitHubStackRegistrar({ repo: TEST_REPO, client: fake.client });

    expect(await syncNativeStacks({ registrar, snapshot: { scope: "ENG", policy, ...evidence } })).toEqual([
      { status: "created", stackNumber: 1, pulls: [101, 102] },
    ]);
  });

  it("re-reads and retries when another request is modifying the stack", async () => {
    const { fake, sync } = setup(chain(1, 2));
    fake.failNextMutation("/stacks", 409);

    expect(await sync()).toEqual([{ status: "created", stackNumber: 1, pulls: [101, 102] }]);
  });

  it("reports a persistent GitHub failure instead of throwing", async () => {
    const { fake, sync } = setup(chain(1, 2));
    for (let tries = 0; tries < 3; tries += 1) fake.failNextMutation("/stacks", 500);

    expect(await sync()).toMatchObject([{ status: "failed", pulls: [101, 102] }]);
    expect(fake.stackMembers()).toEqual([]);
  });

  it.each(["none", "branch"] as const)("does nothing at all when stack.mode is %s", async (stackMode) => {
    const { fake, sync } = setup(chain(1, 2), { stackMode });

    expect(await sync()).toEqual([]);
    expect(fake.requests.filter((request) => request.url.includes("/stacks"))).toEqual([]);
  });
});
