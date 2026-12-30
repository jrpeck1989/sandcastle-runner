# GitHub Issues tracker

`github-issues` is the default tracker for `sandcastle-runner`. Tickets, native dependencies, sub-issues, pull requests, checks, and **GitHub Native Stack**s all live in the same GitHub repository.

For shared label vocabulary, **Factory Constraints**, **Blocked**/**Handoff**/**Hand Back**, and read-only `preview` flags, see [Issue trackers](issue-trackers.md).

## Configuration

`github-issues` is active by default even when `"tracker"` is omitted. Explicit configuration:

```json
{
  "schemaVersion": 1,
  "tracker": {
    "type": "github-issues",
    "ticketFilter": "leaf",
    "labelPrefix": "factory"
  },
  "checks": {
    "command": "npm run check"
  }
}
```

Use `tracker.labels` to rename any default label (see [Shared configuration](issue-trackers.md#shared-configuration)).

## Branch and Base Marker Commit format

GitHub Issues use numeric `TicketId`s (for example `42`, displayed as `#42`):

- **Branch name:** `factory/issue-42`
- **Base Marker Commit subject:** `Start factory work on #42`
- **Base Marker Commit trailers:**
  ```text
  Factory-Issue: 42
  Factory-Base-Branch: main
  Factory-Base-Commit: <40-hex-base-sha>
  ```

The runner never uses automatic issue-closing keywords (`Fixes #42`, `Closes #42`) in pull request descriptions; PR copy uses neutral references (`Ref: #42` / `Relates to #42`) so humans remain in control of closing and merging.

## Dependencies and parent specifications

- **Native dependencies:** The runner reads GitHub's native issue dependencies (`blocked_by` and `blocking`) in both directions and verifies that both sides agree. Dependency cycles or direction mismatches keep affected tickets **Waiting**. Blockers in another repository must be closed before the dependent ticket can start.
- **Sub-issues and parent specs:** Issues with sub-issues (`sub_issues_summary.total > 0`) are treated as parent specifications and are never claimed. When a leaf ticket has a parent issue (`parent_issue_url`), `Plan & Claim` loads the parent specification before claiming so its context and safety constraints reach **Engineer**.
- **Factory Constraints:** Add `## Factory constraints` with `- Requires merge: #42` when a blocker must merge into the **Main Branch** rather than being stacked on. See [**Factory Constraints**](issue-trackers.md#factory-constraints).

## GitHub Apps and permissions

The reusable **Delivery Workflow** (`.github/workflows/delivery.yml`) uses two separate GitHub Apps so no single **Workflow Job** can both push code and approve its own pull request:

1. **Delivery GitHub App** (`SANDCASTLE_APP_CLIENT_ID`, `SANDCASTLE_APP_PRIVATE_KEY`) — mints short-lived, per-job tokens with strictly least-privilege scopes:

   | **Workflow Job** | Token scopes minted |
   | --- | --- |
   | `Plan & Claim` | `contents: read`, `issues: write`, `pull-requests: read`, `checks: read`, `statuses: read`, `administration: read` |
   | `Publish` | `contents: write`, `pull-requests: write`, `issues: write` (never `checks: write`) |
   | `Save Fix Budget` (**Drain** only) | `contents: write` only |
   | `Settle Ticket` | `issues: write` only |
   | `Drain Stack Queue` (**Drain** only) | `contents: write`, `pull-requests: write`, `issues: write`, `checks: read`, `statuses: read` (never `checks: write` or `actions: write`) |
   | `Continue Drain` (**Drain** only) | `actions: write` only |

   Grant **Actions: Read and write** on the delivery App (and accept the permission update on the installation) if you enable CI **Drain** (`stack.autoDrain`).

2. **Dedicated Review GitHub App** (`SANDCASTLE_REVIEW_APP_CLIENT_ID`, `SANDCASTLE_REVIEW_APP_PRIVATE_KEY`) — used exclusively by `Report` with `checks: write` and `pull-requests: read` only. Pass this App's lowercase URL slug (from `https://github.com/apps/<slug>`) as the non-secret `review-app` workflow input so `Plan & Claim` and `Drain Stack Queue` can verify **Independent Approval** check runs (`factory/independent-review` by default, or `review-check-name`).

Every **Engineer** job runs with `permissions: {}` and zero GitHub credentials.

## Main Branch protection

Before live `Plan & Claim` claims a ticket (for both `github-issues` and `linear`) and during `sandcastle-runner doctor`, the runner audits the **Main Branch** via classic branch protection or repository rulesets and fails closed unless human-only merges are enforced:

- At least **1 required approving pull request review**.
- **No bypasses** (`enforce_admins` enabled and no pull request bypass allowances or ruleset bypass actors).
- **Force pushes and branch deletions blocked**.
- **Allow auto-merge disabled** in repository settings.
- Dismissing stale approvals on new commits is recommended (warned by `doctor` if disabled).

### Opting out on repositories without branch protection

Some repositories cannot enable GitHub branch protection or rulesets (for example, private repositories on GitHub Free, where GitHub reports `GITHUB_REF_PROTECTED=false` and returns HTTP 403 from the branch protection API). To run unattended CI deliveries on those repositories, you must explicitly enable **both** gates:

1. In `sandcastle-runner.config.json`:
   ```json
   {
     "schemaVersion": 1,
     "allowUnprotectedDefaultBranch": true
   }
   ```
2. On the reusable **Delivery Workflow** call in `.github/workflows/sandcastle-delivery.yml`:
   ```yaml
   with:
     allow-unprotected-default-branch: true
   ```

**Why both gates are required in CI:** Requiring both the repository config key and the workflow input ensures that neither a stray config commit on an unprotected branch nor an accidental workflow dispatch alone can disable **Main Branch** protection. Setting only one of the two still fails closed in live `Plan & Claim` and live CI `preflight`.

**What changes when both are enabled:**

- `Plan & Claim` and live CI `preflight` skip the `GITHUB_REF_PROTECTED === "true"` check.
- Missing, plan/permission HTTP 403, and partial/weak branch protection findings are downgraded from hard failures to prominent warning annotations (`::warning::`) and GitHub Actions run-summary warnings (`GITHUB_STEP_SUMMARY`) in `Plan & Claim` (rate-limit 403s and non-403 API errors still fail closed).
- `sandcastle-runner doctor` downgrades missing, plan/permission HTTP 403, and partial/weak branch protection findings from `fail` to `warn` whenever `allowUnprotectedDefaultBranch: true` is set, noting that CI also requires `allow-unprotected-default-branch: true`.

**What remains strictly enforced (trade-offs and hard guardrails):**

- **Allow auto-merge remains forbidden:** Whenever repository metadata is readable and `allow_auto_merge` is `true`, `Plan & Claim` and `doctor` still hard-fail. If GitHub omits `allow_auto_merge` for a read-only token, `doctor` and `Plan & Claim` surface an explicit warning stating that auto-merge status could not be verified rather than silently assuming it is disabled.
- **Branch, event, actor, and debug guards remain enforced:** Live runs still require `GITHUB_REF === refs/heads/<default-branch>` (verified against GitHub's reported `default_branch` in `Plan & Claim`), an allowed trigger event (`workflow_dispatch`, `schedule`, or `workflow_call`), a valid `GITHUB_ACTOR`, `RUNNER_DEBUG !== "1"`, and strict per-job secret isolation.
- **Zero direct pushes to the Main Branch:** `Publish` still refuses to push directly to the **Main Branch** or base branch; all work lands on `factory/issue-*` branches via **Runner PR**s.
- **Accepted risk:** Without GitHub branch protection or rulesets, GitHub itself does not prevent collaborators or admins from pushing directly to the **Main Branch**, force-pushing, deleting it, or merging without review. Restrict write access to the **Main Branch**, keep `allow_auto_merge` disabled, and remove both opt-out flags once branch protection is available.

## Onboarding, stacking, and CI Drain

Scaffold the config, caller workflow, and optional **Drain After Merge** workflow:

```sh
sandcastle-runner init --tracker github-issues --drain-after-merge --review-app my-review-app
```

Replace the placeholder release SHA in `.github/workflows/sandcastle-delivery.yml` with a verified 40-character release commit SHA (or pass `--runner-ref <40-hex-sha>`), then audit the setup:

```sh
sandcastle-runner doctor
```

`doctor` fails if a `pull_request` workflow gives a job secrets, write access or a deployment, because the runner's own pull requests would run it. If you need such a job for your team's pull requests, skip the runner's branches in the `if` of every privileged job:

```yaml
if: ${{ !startsWith(github.head_ref, 'factory/') }}
```

`doctor` then warns instead of failing. The guard is safe only while the delivery GitHub App does **not** hold `workflows: write`, because an agent that can edit workflow files can remove it.

Preview the queue locally with a read-only token:

```sh
export GITHUB_TOKEN=...
sandcastle-runner preview --repo owner/repo --review-app my-review-app
```

For **Stack** configuration, **Restack** rules, **Formal Change Request**s, CI **Drain**, and **Drain After Merge**, see [GitHub Native Stacks and queue draining](native-stacks.md). For running one ticket locally in Docker or Podman, see [Local runs, alerts, and the run ledger](local-runs.md).

## Settling and closing tickets

- When `Publish` and `Report` succeed, `Settle Ticket` moves the issue to `factory:awaiting-human` without posting a noise comment.
- When a run fails, is cancelled, or is not approved, `Settle Ticket` moves the issue to `factory:blocked` and posts a **Handoff** comment with next steps. When an **Engineer** job failed, the comment also says why in general terms, for example that preflight stopped because a provider credential is missing. The full error stays in the run.
- The runner never merges pull requests and never closes GitHub issues. Humans review and merge **Runner PR**s and close the corresponding issues as usual.
