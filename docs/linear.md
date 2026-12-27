# Linear tracker

The `linear` tracker delivers Linear issues into GitHub pull requests with full parity across local runs, read-only `preview`, **GitHub Native Stack**s, CI **Drain**, and **Drain After Merge**.

For shared label vocabulary, **Factory Constraints**, **Blocked**/**Handoff**/**Hand Back**, and read-only `preview` flags, see [Issue trackers](issue-trackers.md).

## Configuration and team discovery

Switching a repository from GitHub Issues to Linear is a single config change:

```json
{
  "schemaVersion": 1,
  "tracker": {
    "type": "linear"
  }
}
```

### Fail-closed team discovery

You do not have to hardcode `tracker.teamKey` when your Linear workspace has a single team:

- **Single-team workspace:** When `tracker.teamKey` (and `LINEAR_TEAM_KEY` / `--team`) is omitted, the runner queries the workspace teams and automatically discovers the sole team.
- **Multi-team workspace:** Queue discovery fails closed with an error listing the available team keys (for example `(ENG, PLAT)`) and makes zero Linear or GitHub mutations until you disambiguate by:
  - setting `tracker.teamKey` in `sandcastle-runner.config.json` (or `LINEAR_TEAM_KEY` in the environment, or `--team <key>` on `preview`), or
  - passing an explicit prefixed ticket ID (for example `--issue ENG-250` or workflow input `issue: ENG-250`), or targeted `--tickets` on `preview`.
- **Zero visible teams:** Fails closed and prompts you to verify `LINEAR_API_KEY` permissions or set `tracker.teamKey`.

### Labels and state precedence

Linear uses the same **Ticket Stage** and queue labels as GitHub Issues (`ready-for-agent`, `factory:run`, `factory:implementing`, `factory:reviewing`, `factory:fixing`, `factory:awaiting-human`, `factory:blocked`) plus a completion label (`factory:done` by default, or `<labelPrefix>:done`, overridable via `tracker.labels.done`). Missing stage or `done` labels are created automatically on the Linear team in a race-safe manner.

- **`factory:done` wins over stuck stage labels:** A ticket carrying `factory:done` always resolves as closed even if a crashed run left an active stage label behind, and stage transitions refuse to mutate a ticket already marked `factory:done`.
- **Native workflow states:** Linear issues in native `completed` or `canceled` workflow states also resolve as closed. The runner itself never mutates Linear's native workflow state.
- **Dependencies and parent specs:** Incoming and outgoing Linear `blocks` relations (`inverseRelations` and `relations`) drive dependency ordering and stacking, including cross-team blockers. Parent specs are loaded for child issues (parent descriptions are kept whole up to 20,000 characters and truncated beyond that; child descriptions are never truncated).

## Prefixed `TicketId`, branch names, and Base Marker Commit

Linear tickets keep their full team-prefixed `TicketId` (for example `ENG-250` or `PLAT-12`) across branches, commits, checkpoints, and **Repair State**:

- **Branch name:** `factory/issue-<TEAM>-<N>` (for example `factory/issue-ENG-250`)
- **Base Marker Commit subject:** `Start factory work on ENG-250`
- **Base Marker Commit trailers:**
  ```text
  Factory-Issue: ENG-250
  Factory-Base-Branch: main
  Factory-Base-Commit: <40-hex-base-sha>
  ```
- **Factory Constraints:** Use the full prefixed ID in Linear descriptions:
  ```markdown
  ## Factory constraints

  - Requires merge: ENG-250
  ```

## Shared GitHub PR, check, review, and GitHub Native Stack evidence

When tickets live in Linear and code lives on GitHub, the runner reads pull requests, check runs, commit statuses, reviews, **Formal Change Request**s, and **GitHub Native Stack**s directly from GitHub — using the exact same rules as `github-issues`:

- **Live CI runs (fail-closed):** Both `LINEAR_API_KEY` and GitHub App credentials (`SANDCASTLE_APP_CLIENT_ID` / `SANDCASTLE_APP_PRIVATE_KEY`, plus `SANDCASTLE_REVIEW_APP_*` for **Independent Approval**) are required. Live `Plan & Claim` enforces the same **Main Branch** protection checks (`GITHUB_REF_PROTECTED === "true"` and GitHub API branch protection / `allow_auto_merge: false`) for `linear` as it does for `github-issues`, and refuses to claim a ticket if branch protection, a GitHub token, or a repository slug is missing.
- **Opting out on unprotected repositories:** If your repository cannot enable GitHub branch protection (for example, a private repo on GitHub Free returning HTTP 403), you can explicitly opt out by setting **both** `allowUnprotectedDefaultBranch: true` in `sandcastle-runner.config.json` **and** `allow-unprotected-default-branch: true` on the `.github/workflows/delivery.yml` call. Requiring both prevents either a stray config edit on an unprotected branch or a one-off workflow dispatch from weakening **Main Branch** protection — setting only one still fails closed. When both are enabled, missing, plan/permission HTTP 403, and partial/weak branch protection findings are downgraded to prominent stdout and `GITHUB_STEP_SUMMARY` warnings (while rate-limit 403s and non-403 API errors still fail closed), and `GITHUB_REF === refs/heads/<default-branch>` (matching GitHub's `default_branch`), allowed trigger events, `GITHUB_ACTOR`, `RUNNER_DEBUG !== "1"`, zero direct pushes to the **Main Branch**, and `allow_auto_merge: false` (whenever readable; omitted `allow_auto_merge` emits an explicit unverifiable warning) remain strictly enforced. See [Main Branch protection](github-issues.md#main-branch-protection) for full details and trade-offs.
- **Local runs:** Set both `LINEAR_API_KEY` and `GITHUB_TOKEN` (or `GH_TOKEN`) so dependent tickets stack on approved **Runner PR**s in `branch` and `github-native` mode and published PRs are linked back to Linear. See [Local runs, alerts, and the run ledger](local-runs.md#linear-tickets-with-code-on-github).
- **Read-only `preview` with only `LINEAR_API_KEY`:** Still works cleanly. Without `GITHUB_TOKEN` / `GH_TOKEN` (or a known repository), `preview` reports pull requests and stacks as an evidence gap so no ticket is falsely shown as ready to start. When a GitHub token is present, `preview` resolves the repository from `--repo`, then `GITHUB_REPOSITORY`, then the `origin` git remote.
- **No `tracker.lightweightStack` needed:** Because real GitHub PR evidence is read directly, leave `tracker.lightweightStack` unset/false when your code is hosted on GitHub.

## Onboarding and GitHub Actions setup

Scaffold a Linear configuration, commit-SHA-pinned caller workflow, and optional **Drain After Merge** workflow:

```sh
sandcastle-runner init --tracker linear --drain-after-merge --review-app my-review-app
```

- For multi-team Linear workspaces, also pass `--team-key PLAT` (without `--team-key`, `init` writes `"teamKey": "ENG"`, which you can change to your team key or remove in a single-team workspace).
- Pass `--credential-mode subscription` to bill model usage to a subscription instead of an API key. See [Scaffolding with `init --tracker`](issue-trackers.md#scaffolding-with-init---tracker).
- Pass `--runner-ref <40-hex-sha>` to pin `.github/workflows/delivery.yml` immediately.

### Required secrets in the caller workflow

`init --tracker linear` wires `LINEAR_API_KEY` into the caller workflow alongside the GitHub App and model provider secrets:

```yaml
jobs:
  deliver:
    uses: jrpeck1989/sandcastle-runner/.github/workflows/delivery.yml@<release commit SHA>
    permissions:
      contents: read
    with:
      config-path: sandcastle-runner.config.json
      issue: ${{ inputs.issue }}
      mode: ${{ inputs.mode }}
      stack-drain: true
      review-app: my-review-app
    secrets:
      SANDCASTLE_APP_CLIENT_ID: ${{ secrets.SANDCASTLE_APP_CLIENT_ID }}
      SANDCASTLE_APP_PRIVATE_KEY: ${{ secrets.SANDCASTLE_APP_PRIVATE_KEY }}
      SANDCASTLE_REVIEW_APP_CLIENT_ID: ${{ secrets.SANDCASTLE_REVIEW_APP_CLIENT_ID }}
      SANDCASTLE_REVIEW_APP_PRIVATE_KEY: ${{ secrets.SANDCASTLE_REVIEW_APP_PRIVATE_KEY }}
      LINEAR_API_KEY: ${{ secrets.LINEAR_API_KEY }}
      # Plus your configured model provider secrets
```

Store a Linear personal API key in repository secret `LINEAR_API_KEY` (the runner sends it as bare `Authorization: <key>` to `https://api.linear.app/graphql`).

For GitHub App scopes (including **Actions: Read and write** for CI **Drain**), `drain-count` input wiring, and **Drain After Merge**, see [GitHub Native Stacks and queue draining](native-stacks.md#draining-in-github-actions). Because Linear branches use `factory/issue-<TEAM>-<N>`, the `factory/issue-` prefix filter in `.github/workflows/drain-after-merge.yml` matches Linear **Runner PR**s automatically.

## Strict `LINEAR_API_KEY` security boundary

Across the reusable **Delivery Workflow** (`.github/workflows/delivery.yml`) and **Drain After Merge**, `LINEAR_API_KEY` is scoped to the minimum set of trusted live jobs that read or update Linear tickets:

| **Workflow Job** / workflow | Receives `LINEAR_API_KEY`? | Reason |
| --- | --- | --- |
| `Plan & Claim` (live step only) | **Yes** | Reads the Linear queue, reconciles merged **Runner PR**s to `factory:done`, and claims the chosen ticket (`factory:implementing`). |
| `Settle Ticket` (live step only) | **Yes** | Moves the ticket to `factory:awaiting-human` (and attaches the **Runner PR** URL) or `factory:blocked` (with a **Handoff** comment). |
| `Drain Stack Queue` (live step only) | **Yes** | Reads the Linear queue, reconciles merged **Runner PR**s to `factory:done`, parks conflicted or exhausted tickets, and chooses the next ticket. |
| **Engineer** (all single-provider and provider-separated jobs) | **No** | Untrusted candidate code and AI model containers never receive tracker or GitHub credentials. |
| `Publish` | **No** | Pushes the branch, opens/updates the **Runner PR**, and syncs **GitHub Native Stack**s from GitHub PRs alone. |
| `Report` | **No** | Posts the **Independent Approval** check run with the checks-write-only review App. |
| `Save Fix Budget` | **No** | Writes **Repair State** to `refs/sandcastle/repair-state/` with `contents: write` only. |
| `Continue Drain` | **No** | Dispatches the follow-up workflow run with `actions: write` only. |
| **Drain After Merge** (`.github/workflows/drain-after-merge.yml`) | **No** | Secret-free workflow with `actions: write` only and no checkout. |

Simulated runs never expose `LINEAR_API_KEY` to any job.

## Idempotent Runner PR URL attachment

When a ticket settles to `factory:awaiting-human` (in CI `Settle Ticket` or after a local publish), the runner attaches the **Runner PR** URL to the Linear issue via Linear's `attachmentCreate` mutation:

- **Idempotent across re-runs and Restacks:** Linear deduplicates attachments on `(issueId, url)`, so restacking, re-reviewing, or answering a **Formal Change Request** on an existing **Runner PR** never creates duplicate attachments.
- **Zero happy-path comments:** Successful deliveries post no comment on Linear. Comments are reserved strictly for **Blocked** **Handoff**s.
- **Non-fatal on transient failure:** If attaching the PR URL fails transiently after `factory:awaiting-human` is set, the runner emits a warning annotation/message and preserves the `factory:awaiting-human` transition without failing the job or rolling the stage back.

## Automatic post-merge reconciliation to `factory:done`

Merging a **Runner PR** on GitHub does not automatically update labels on the linked Linear issue, even when Linear's own GitHub integration moves the issue to a `completed` state. To keep the queue moving without manual label cleanup, live `Plan & Claim` and **Drain** (`Drain Stack Queue` in CI and local stack automation) automatically reconcile merged **Runner PR**s before selecting the next ticket.

### Qualification rules

A Linear ticket is reconciled to `factory:done` only when **all** of the following hold:

1. The ticket does not carry `factory:done` and is not in a Linear `canceled` state. A ticket in a native `completed` state still qualifies, because Linear's GitHub integration can complete it before the runner updates its labels. Only its labels change: a `completed` ticket is never claimed or run again.
2. Its only **Ticket Stage** label is `factory:awaiting-human`.
3. It has **zero** open **Runner PR**s.
4. It has at least one merged **Runner PR** from the same repository whose base branch was the **Main Branch**.

### What reconciliation does (and never does)

- **Atomic label update:** Adds `factory:done` (or your configured `tracker.labels.done` / `<labelPrefix>:done`) and removes both `factory:awaiting-human` and `factory:run`.
- **Preserves unrelated labels:** Every domain, team, or triage label (such as `ready-for-agent` or `backend`) is left untouched.
- **Never mutates Linear's native workflow state:** Only labels are updated, leaving Linear's native workflow states under your team's own rules or GitHub integration.
- **Immediate same-run effect:** Whenever any ticket is reconciled, the runner re-reads the queue snapshot immediately, so dependent tickets — including those gated by `- Requires merge: <ID>` **Factory Constraints** — unblock in the same **Drain** pass.
- **Ignores non-qualifying merges and stages:** Pull requests merged into non-main branches (for example into a parent **Stack** branch), tickets in `factory:blocked` or active stages (`implementing`, `reviewing`, `fixing`), tickets with conflicting or missing stage labels, and tickets that still have an open **Runner PR** are never auto-reconciled.
