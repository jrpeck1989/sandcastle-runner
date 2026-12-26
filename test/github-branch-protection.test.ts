import { describe, expect, it } from "vitest";
import { readGitHubBranchProtection } from "../src/adapters/github-branch-protection.ts";
import { createGitHubReadOnlyTransport } from "../src/adapters/github-http.ts";
import {
  evaluateBranchProtection,
  isOptOutEligibleBranchProtectionFailure,
} from "../src/core/doctor.ts";

const REPO = "example-org/example-repo";

interface MockEndpoint {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

const readWith = async (endpoints: {
  readonly repo?: MockEndpoint;
  readonly protection?: MockEndpoint;
  readonly rules?: MockEndpoint;
}) => {
  const fetchFn: typeof fetch = (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const prefix = `https://api.github.com/repos/${REPO}`;
    const pick = (): MockEndpoint => {
      if (url === prefix) {
        return endpoints.repo ?? { status: 200, body: { default_branch: "main", allow_auto_merge: false } };
      }
      if (url === `${prefix}/branches/main/protection`) {
        return endpoints.protection ?? { status: 404, body: { message: "Branch not protected" } };
      }
      if (url === `${prefix}/rules/branches/main`) {
        return endpoints.rules ?? { status: 200, body: [] };
      }
      return { status: 404, body: { message: "Not Found" } };
    };
    const res = pick();
    return Promise.resolve(
      new Response(JSON.stringify(res.body), {
        status: res.status,
        headers: { "content-type": "application/json", ...res.headers },
      }),
    );
  };
  return readGitHubBranchProtection({
    repo: REPO,
    get: createGitHubReadOnlyTransport("test-readonly-token", fetchFn),
  });
};

describe("readGitHubBranchProtection & fail-closed API error handling", () => {
  it("fails closed on 404+500, 403+500, and 500+200 (even with rulesets) even when allowUnprotectedDefaultBranch is true", async () => {
    const cases: readonly { readonly name: string; readonly protection: MockEndpoint; readonly rules: MockEndpoint }[] = [
      {
        name: "404 classic + 500 rulesets",
        protection: { status: 404, body: { message: "Branch not protected" } },
        rules: { status: 500, body: { message: "Internal Server Error" } },
      },
      {
        name: "403 classic + 500 rulesets",
        protection: { status: 403, body: { message: "Upgrade to GitHub Pro" } },
        rules: { status: 500, body: { message: "Internal Server Error" } },
      },
      {
        name: "500 classic + 200 empty rulesets",
        protection: { status: 500, body: { message: "Internal Server Error" } },
        rules: { status: 200, body: [] },
      },
      {
        name: "500 classic + 200 non-empty rulesets",
        protection: { status: 500, body: { message: "Internal Server Error" } },
        rules: {
          status: 200,
          body: [
            { type: "pull_request", parameters: { required_approving_review_count: 1 } },
            { type: "non_fast_forward" },
            { type: "deletion" },
          ],
        },
      },
    ];

    for (const testCase of cases) {
      const snapshot = await readWith({ protection: testCase.protection, rules: testCase.rules });
      expect(snapshot.kind, testCase.name).toBe("unreadable");
      if (snapshot.kind === "unreadable") {
        expect(snapshot.status, testCase.name).toBe(500);
      }
      const optedInFindings = evaluateBranchProtection(snapshot, { allowUnprotectedDefaultBranch: true });
      expect(
        optedInFindings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_UNREADABLE" && f.status === "fail"),
        testCase.name,
      ).toBe(true);
      expect(isOptOutEligibleBranchProtectionFailure(snapshot), testCase.name).toBe(false);
    }
  });

  it("fails closed on rate-limit 403 responses (header or message) even when allowUnprotectedDefaultBranch is true", async () => {
    const rateLimitCases: readonly { readonly name: string; readonly protection: MockEndpoint; readonly rules: MockEndpoint }[] = [
      {
        name: "x-ratelimit-remaining: 0 on protection",
        protection: {
          status: 403,
          headers: { "x-ratelimit-remaining": "0" },
          body: { message: "Forbidden" },
        },
        rules: { status: 200, body: [] },
      },
      {
        name: "retry-after header on rulesets",
        protection: { status: 404, body: { message: "Branch not protected" } },
        rules: {
          status: 403,
          headers: { "retry-after": "60" },
          body: { message: "You have exceeded a secondary rate limit." },
        },
      },
      {
        name: "rate limit message without headers",
        protection: { status: 403, body: { message: "API rate limit exceeded for installation" } },
        rules: { status: 403, body: { message: "API rate limit exceeded for installation" } },
      },
    ];

    for (const testCase of rateLimitCases) {
      const snapshot = await readWith({ protection: testCase.protection, rules: testCase.rules });
      expect(snapshot.kind, testCase.name).toBe("unreadable");
      if (snapshot.kind === "unreadable") {
        expect(snapshot.rateLimited, testCase.name).toBe(true);
      }
      const optedInFindings = evaluateBranchProtection(snapshot, { allowUnprotectedDefaultBranch: true });
      expect(
        optedInFindings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_UNREADABLE" && f.status === "fail"),
        testCase.name,
      ).toBe(true);
      expect(isOptOutEligibleBranchProtectionFailure(snapshot), testCase.name).toBe(false);
    }
  });

  it("fails closed on HTTP 403 when reading repository metadata itself (scope: repo)", async () => {
    const snapshot = await readWith({
      repo: { status: 403, body: { message: "Resource not accessible by integration" } },
    });
    expect(snapshot.kind).toBe("unreadable");
    if (snapshot.kind === "unreadable") {
      expect(snapshot.scope).toBe("repo");
    }
    const optedInFindings = evaluateBranchProtection(snapshot, { allowUnprotectedDefaultBranch: true });
    expect(optedInFindings.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_UNREADABLE" && f.status === "fail")).toBe(true);
    expect(isOptOutEligibleBranchProtectionFailure(snapshot)).toBe(false);
  });

  it("preserves omitted allow_auto_merge as 'unknown' and emits DOCTOR_AUTO_MERGE_UNVERIFIABLE warning", async () => {
    const missingProtection = await readWith({
      repo: { status: 200, body: { default_branch: "main" } },
      protection: { status: 404, body: { message: "Branch not protected" } },
      rules: { status: 200, body: [] },
    });
    expect(missingProtection.kind).toBe("checked");
    if (missingProtection.kind === "checked") {
      expect(missingProtection.allowAutoMerge).toBe("unknown");
    }
    const optedInMissing = evaluateBranchProtection(missingProtection, { allowUnprotectedDefaultBranch: true });
    expect(optedInMissing.some((f) => f.code === "DOCTOR_AUTO_MERGE_UNVERIFIABLE" && f.status === "warn")).toBe(true);
    expect(optedInMissing.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_MISSING" && f.status === "warn")).toBe(true);
    expect(optedInMissing.some((f) => f.status === "fail")).toBe(false);

    const forbidden403 = await readWith({
      repo: { status: 200, body: { default_branch: "main" } },
      protection: { status: 403, body: { message: "Upgrade to GitHub Pro" } },
      rules: { status: 200, body: [] },
    });
    expect(forbidden403.kind).toBe("unreadable");
    if (forbidden403.kind === "unreadable") {
      expect(forbidden403.allowAutoMerge).toBe("unknown");
    }
    const optedIn403 = evaluateBranchProtection(forbidden403, { allowUnprotectedDefaultBranch: true });
    expect(optedIn403.some((f) => f.code === "DOCTOR_AUTO_MERGE_UNVERIFIABLE" && f.status === "warn")).toBe(true);
    expect(optedIn403.some((f) => f.code === "DOCTOR_BRANCH_PROTECTION_UNREADABLE" && f.status === "warn")).toBe(true);
    expect(optedIn403.some((f) => f.status === "fail")).toBe(false);
  });
});
