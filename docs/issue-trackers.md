# Issue trackers

`sandcastle-runner` separates issue tracking from code hosting and execution through a single tracker port. The same **Delivery Workflow**, queue selection, **Factory Constraints**, **Checkpoint** resume, and read-only `preview` engine work across every supported tracker.

## Supported trackers

| Tracker (`tracker.type`) | Ticket ID format | Branch format | CI **Drain** & **Drain After Merge** | Guide |
| --- | --- | --- | --- | --- |
| `github-issues` (default) | Numeric (`42`, displayed `#42`) | `factory/issue-42` | Supported | [GitHub Issues](github-issues.md) |
| `linear` | Team-prefixed (`ENG-250`) | `factory/issue-ENG-250` | Supported | [Linear](linear.md) |
| `local-markdown` | Numeric or prefixed (`42`, `LOCAL-7`) | `factory/issue-42`, `factory/issue-LOCAL-7` | Local runs only | [Local Markdown](#local-markdown) |

## Shared configuration

Configure the tracker under `"tracker"` in `sandcastle-runner.config.json` (or `.sandcastle-runner.json`) at the repository root:

```json
{
  "schemaVersion": 1,
  "tracker": {
    "type": "github-issues",
    "ticketFilter": "leaf",
    "labelPrefix": "factory"
  }
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `tracker.type` | `"github-issues"` | One of `"github-issues"`, `"linear"`, or `"local-markdown"`. |
| `tracker.ticketFilter` | `"leaf"` | `"leaf"` runs any open ticket with no sub-issues (`subIssueCount === 0`). `"child-only"` additionally requires a parent specification (`parentId !== null`). Parent specifications with sub-issues are never claimed. |
| `tracker.labelPrefix` | `"factory"` | Prefix for runner-managed **Ticket Stage** and queue labels (for example `factory:run`, `factory:blocked`). |
| `tracker.labels` | _(derived)_ | Optional map overriding individual label names: `run`, `implementing`, `reviewing`, `awaitingHuman` (or `awaiting-human`), `fixing`, `blocked`, `done`, `readyForAgent` (or `ready-for-agent`), `readyForHuman` (or `ready-for-human`), and `notReady` (or `not-ready`, comma-separated). |
| `tracker.teamKey` | _(auto-discovered)_ | Linear team key (for example `"ENG"`). See [Linear](linear.md#configuration-and-team-discovery). |
| `tracker.directory` | `"tickets"` | Directory of `.md` ticket files for `local-markdown`. |
| `tracker.lightweightStack` | `false` | Optional `branch`-mode stacking without GitHub PR evidence (primarily for `local-markdown`). Not needed when code is hosted on GitHub. |

## Shared concepts

### Queue and Ticket Stage labels

Every tracker uses the same label vocabulary (customizable via `tracker.labelPrefix` and `tracker.labels`):

- **Triage & opt-in labels (human-managed):**
  - `ready-for-agent` — required before the runner will consider a ticket.
  - `factory:run` — opts a ready ticket into automated execution. A ticket without `factory:run` is **Parked** (or not yet queued) and is never claimed.
  - `ready-for-human` — explicitly marks a ticket as human-only; the runner skips it.
  - `needs-triage`, `needs-info`, `wontfix` — default `notReady` labels; any one prevents execution.
- **Active Ticket Stage labels (runner-managed):**
  - `factory:implementing`, `factory:reviewing`, `factory:fixing` — indicate a live run owns the ticket. Only one ticket runs at a time; while any open ticket carries an active stage label, the queue refuses to start another ticket.
- **Waiting & stopped Ticket Stage labels (runner-managed):**
  - `factory:awaiting-human` — a **Runner PR** is open and waiting on human review or merge.
  - `factory:blocked` — the runner stopped and needs human intervention. See [Stopping, **Blocked**, **Handoff**, and **Hand Back**](#stopping-blocked-handoff-and-hand-back).
- **Completion label (label-driven trackers):**
  - `factory:done` — used by label-driven trackers such as Linear to record completed work without mutating native workflow states. See [Automatic post-merge reconciliation to `factory:done`](linear.md#automatic-post-merge-reconciliation-to-factorydone).

### Factory Constraints

By default, when `stack.mode` is `"branch"` or `"github-native"`, a dependent ticket may build on its open blocker's approved **Runner PR** at a **Stack Tip**. To override that and force a blocker to merge into the **Main Branch** before a ticket starts, add a `## Factory constraints` section to the ticket description:

```markdown
## Factory constraints

- Requires merge: #42
```

For prefixed trackers such as Linear, use the full ticket ID (`- Requires merge: ENG-250`). Multiple IDs can be comma-separated on one line or listed on separate bullets.

Rules enforced by the queue:

- Every ticket listed under `Requires merge:` must already be a native blocker (`blockedBy`) of the ticket. Naming a ticket that is not a native blocker keeps the ticket **Waiting**.
- Any unrecognised line or duplicate `## Factory constraints` section keeps the ticket **Waiting** until fixed.
- A blocker named in `Requires merge:` must be closed and have a verified merged **Runner PR** targeting the **Main Branch**.

### Stopping, Blocked, Handoff, and Hand Back

The runner distinguishes three non-active states:

- **Waiting** — a healthy queued ticket that cannot start yet (for example, an open dependency, pending checks on a parent **Runner PR**, a pending **Restack**, or full **Stack** limits). It starts automatically once the condition clears.
- **Parked** — a ticket held out of automation by a human (no `factory:run` label, or labelled `ready-for-human` / a `notReady` label).
- **Blocked** — the runner had to stop on the ticket because of something it cannot resolve itself (exhausted fix cycles, a sandbox failure, a **Restack** conflict, or an unresolvable specification problem).

When a ticket becomes **Blocked**, the runner applies `factory:blocked` and posts a structured **Handoff** comment detailing why it stopped, any remaining review findings, and what a human needs to do next.

To **Hand Back** a **Blocked** ticket for another attempt, remove `factory:blocked`. Removing the label does not reset spent fix budgets stored in the ticket's **Repair State** — see [Handing a ticket back](native-stacks.md#handing-a-ticket-back) for how unchanged branches, pushed human fixes, and new **Formal Change Request**s behave.

### Read-only queue `preview`

`sandcastle-runner preview` inspects the configured tracker without mutating remote state and without calling any AI model. It shows the dependency-ordered queue, which ticket would run next, its resolved **Base Branch**, open **Stack**s, any evidence gaps, and the exact skip reason for every other ticket:

```sh
sandcastle-runner preview
sandcastle-runner preview --issue ENG-250
sandcastle-runner preview --tracker linear --team PLAT --repo owner/repo --json
```

Useful flags:

- `--config <path>` — path to `sandcastle-runner.config.json`.
- `--tracker <github-issues|linear|local-markdown>` — override `tracker.type` for the preview.
- `--repo <owner/name>` — GitHub repository slug (used by `github-issues` and for GitHub PR evidence in `linear`).
- `--team <key>` — Linear team key override (falls back to `tracker.teamKey`, `LINEAR_TEAM_KEY`, or single-team auto-discovery).
- `--dir <path>` (or `--directory <path>`) — ticket directory override for `local-markdown`.
- `--issue <id>` (or `--ticket <id>`) — explain one specific ticket ID.
- `--tickets <id1,id2,...>` (or repeated `--target <id>`) — scope preview to a targeted set of ticket IDs plus their transitive blockers.
- `--ticket-filter <leaf|child-only>`, `--stack-mode <none|branch|github-native>`, `--max-stacks <n>`, `--max-pulls-per-stack <n>`, `--lightweight-stack` — override queue policy options for the preview.
- `--review-app <slug>`, `--review-check <name>` — verify **Independent Approval** check runs (or set `SANDCASTLE_REVIEW_APP` / `SANDCASTLE_REVIEW_CHECK`).
- `--json` — emit machine-readable JSON instead of Markdown.

### Scaffolding with `init --tracker`

Use `sandcastle-runner init` to scaffold `sandcastle-runner.config.json` and (for `github-issues` and `linear`) a commit-SHA-pinned GitHub Actions caller workflow:

```sh
# GitHub Issues with GitHub Native Stacks and Drain After Merge
sandcastle-runner init --tracker github-issues --drain-after-merge --review-app my-review-app

# Linear with GitHub Native Stacks and Drain After Merge
sandcastle-runner init --tracker linear --drain-after-merge --review-app my-review-app

# Local Markdown (config only; no CI workflow)
sandcastle-runner init --tracker local-markdown --tickets-dir tickets
```

Pass `--runner-ref <40-hex-sha>` to pin `.github/workflows/delivery.yml` immediately, `--team-key <KEY>` to set `tracker.teamKey` for multi-team Linear workspaces, and `--check-command "<cmd>"` if your project check command cannot be auto-detected. Run `sandcastle-runner doctor` afterward to audit the repository before enabling live writes.

Pass `--credential-mode <api-key|subscription>` to choose how the model providers bill you. It sets `credentialMode` on the `implement`, `fix`, and `review` roles (the PR writer inherits it) and wires the matching secret into the caller workflow, for example `SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN` instead of `SANDCASTLE_CLAUDE_API_KEY`. Every harness you choose must support the mode: `claude-code` and `codex` support both, while `antigravity` and `opencode` support only `api-key`. Without the flag, each harness uses its default mode (`api-key`).

## Local Markdown

The `local-markdown` tracker stores tickets as plain `.md` files with YAML frontmatter in a repository directory (default `tickets/`), suited for solo or offline local workflows.

### Configuration

```json
{
  "schemaVersion": 1,
  "tracker": {
    "type": "local-markdown",
    "directory": "tickets",
    "ticketFilter": "leaf"
  }
}
```

### Ticket file format

Every `.md` file in `tracker.directory` that begins with YAML frontmatter is loaded as a ticket; files without frontmatter (such as `README.md`) and dotfiles are ignored.

```markdown
---
id: LOCAL-1
title: Add health check endpoint
state: open
labels:
  - ready-for-agent
  - factory:run
parent: LOCAL-0
blockedBy:
  - LOCAL-0
---

Expose `GET /health` returning `200 OK`.

## Acceptance criteria

- [ ] `GET /health` returns JSON `{ "ok": true }`.
```

Supported frontmatter fields:

- `id` (defaults to the filename stem), `displayId` (defaults to `#<id>` for numeric IDs or `<id>` otherwise), `title` (defaults to the first `# ` heading or `id`).
- `state` (or `status`): `open` (default) or `closed` / `done` / `completed`.
- `labels`: inline YAML list (`[a, b]`) or block list.
- `parent` (or `parentId`) and `subIssueCount` (or `sub_issue_count`).
- `blockedBy` (or `blocked_by`) and optional `blocking` (derived symmetrically from `blockedBy` when omitted).
- `branch` (or `branchName`), `branchSha` (or `branch_sha`), and `url` (optional metadata for lightweight branch stacking).

**Ticket Stage** updates atomically rewrite only the `labels` block in frontmatter. **Handoff** comments are appended under `## Comments` (or `## Handover`) as `<!-- sandcastle-comment {...} -->` entries without disturbing frontmatter or the ticket body. Human comments can also be written under `## Comments` using `### Author (timestamp)` headings.

### Stacking and limitations

- **Lightweight branch stacking (optional):** If you do not open GitHub PRs, set `stack.mode: "branch"` and `tracker.lightweightStack: true` so a `factory:awaiting-human` blocker unblocks its dependant onto its branch.
- **Local runs only:** `sandcastle-runner init --tracker local-markdown` omits the GitHub Actions caller workflow by default. CI **Drain** (`stack.autoDrain`) and **Drain After Merge** are supported only for `github-issues` and `linear`. If a `local-markdown` ticket is run through the reusable workflow, `Settle Ticket` skips file writes and prints a notice with the stage label to update by hand.
- **Working tree note:** During a [local run](local-runs.md), the runner keeps its git worktrees outside your checkout and touches your working tree only to update `local-markdown` ticket files.
