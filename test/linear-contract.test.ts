import { createGitHubPullEvidenceReader } from "../src/adapters/github-pull-evidence.ts";
import { createLinearTransport } from "../src/adapters/linear-http.ts";
import { createLinearIssueTracker } from "../src/adapters/linear-tracker.ts";
import { DEFAULT_QUEUE_POLICY } from "../src/core/issue-tracker.ts";
import {
  runIssueTrackerContractTests,
  type ContractScenarioSeed,
} from "./contracts/issue-tracker-contract.ts";
import { contractPullFixtures, createFakeGitHub, TEST_MAIN_SHA, TEST_REPO } from "./helpers/fake-github.ts";
import { createFakeLinearServer, seedTicketsToFakeLinear } from "./helpers/fake-linear.ts";

const API_KEY = "test-linear-api-key-contract";

const createLinearContractSetup =
  (options: { readonly workspaceTeamKey: string; readonly teamId: string; readonly configureTeamKey: boolean }) =>
  (seed: ContractScenarioSeed) => {
    const policy = {
      ...DEFAULT_QUEUE_POLICY,
      ...seed.policy,
      approval: {
        ...DEFAULT_QUEUE_POLICY.approval,
        ...seed.policy?.approval,
      },
    };
    const fake = createFakeLinearServer(seedTicketsToFakeLinear(seed.tickets, options.workspaceTeamKey), {
      apiKey: API_KEY,
      teams: [{ id: options.teamId, key: options.workspaceTeamKey }],
      pageSize: 2,
    });
    const github = createFakeGitHub([], { pulls: contractPullFixtures(seed.pulls, policy) });
    const tracker = createLinearIssueTracker({
      ...(options.configureTeamKey ? { teamKey: options.workspaceTeamKey } : {}),
      request: createLinearTransport(API_KEY, { fetchFn: fake.fetchFn }),
      policy,
      readPullEvidence: createGitHubPullEvidenceReader({ repo: TEST_REPO, get: github.client.get }),
    });

    return {
      tracker,
      mutationCount: () => fake.mutations.length + github.mutations.length,
      attachmentCount: (ticketId: string) => fake.issuesById.get(ticketId)?.attachments.length ?? 0,
      defaultBranchName: "main",
      defaultBranchSha: TEST_MAIN_SHA,
    };
  };

runIssueTrackerContractTests("linear", {
  supportsDirectionMismatch: true,
  supportsPullStacks: true,
  supportsPullRequestLinks: true,
  supportsMarkDone: true,
  setup: createLinearContractSetup({ workspaceTeamKey: "ENG", teamId: "team-uuid-eng", configureTeamKey: true }),
});

runIssueTrackerContractTests("linear (single-team auto-discovery)", {
  supportsDirectionMismatch: true,
  supportsPullStacks: true,
  supportsPullRequestLinks: true,
  supportsMarkDone: true,
  setup: createLinearContractSetup({ workspaceTeamKey: "OPS", teamId: "team-uuid-ops", configureTeamKey: false }),
});
