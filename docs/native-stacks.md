# GitHub Native Stacks and queue draining

This module is optional. It runs only when `stack.mode` is `"github-native"`. In every other mode, `runStackAutomation` returns before it reads or writes anything.

You can use it in two ways. Both follow the same rules for restacks, budgets and which ticket comes next.

- **On your machine:** no CLI command calls it yet. Call `runStackAutomation` from `sandcastle-runner/core`, with the adapters from `sandcastle-runner/adapters`. One call works through the queue.
- **In GitHub Actions:** the delivery workflow works through the queue, one workflow run per ticket. See [Draining in GitHub Actions](#draining-in-github-actions).

## Configuration

```json
{
  "schemaVersion": 1,
  "stack": {
    "mode": "github-native",
    "maxStacks": 3,
    "maxPullsPerStack": 5,
    "maxChangeRequestFixCycles": 2,
    "autoDrain": true,
    "maxTicketsPerDrain": 10
  }
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `maxStacks` | 3 | Open stacks allowed at once. A single PR counts as a stack. |
| `maxPullsPerStack` | 5 | Open PRs allowed in one stack. |
| `maxChangeRequestFixCycles` | 2 | Fix attempts for each formal change request. |
| `autoDrain` | `false` | When off, one pass runs one ticket. |
| `maxTicketsPerDrain` | 10 | Tickets one pass may run when `autoDrain` is on. |

In GitHub Actions, pass `review-app` (the review App's URL slug from `https://github.com/apps/<slug>`) and any `review-check-name` override to `.github/workflows/delivery.yml` so Plan & Claim can verify independent approvals on open pull requests. Each open pull request must also have at least one passing check of its own (a check run or commit status besides the independent review check); a pull request with no checks of its own is treated as not ready yet and cannot be built on, even after the independent review approves it.

## What one pass does

The pass repeats these steps until nothing can run or the limit is reached. It never merges a PR.

1. **Restack.** Every open runner PR must sit on the current commit of its base branch. If the base advanced or merged, the PR's commits are replayed onto the new base, parents first. This includes PRs on the default branch, because the queue does not extend a stack whose bottom PR is behind it.
2. **Register.** Two or more stacked PRs are registered with GitHub's [stacks API](https://docs.github.com/rest/pulls/stacks). GitHub does not accept a stack of one.
3. **Run one ticket.** **Formal Change Request**s come first, then failing CI check repairs on open **Runner PR**s (using the ticket's ordinary fix budget) and open **Runner PR**s that need another review (after a **Restack** or **Hand Back**), then the next unblocked ticket (extending the oldest eligible **Stack** before starting a new one). Repairs run bottom-up so no pull request is worked on above an unsettled ancestor.

The pass stops early if another run owns a ticket, or if the runner's host fails.

## Draining in GitHub Actions

Each ticket gets its own run of the delivery workflow, so it passes through the same separate jobs as any other ticket. Three more jobs run around it:

1. **Save Fix Budget** stores how many fixes the ticket has used, before the ticket is released. If it fails, the ticket is blocked instead.
2. **Drain Stack Queue** runs after the ticket is settled. It restacks, registers stacks, and checks whether another ticket can run. It has the same write access as Publish (plus `checks: read`, `statuses: read`, and — on live runs — `LINEAR_API_KEY` when `tracker.type` is `"linear"`). It has no model credential and never runs code from your repository. `Save Fix Budget`, `Continue Drain`, and **Drain After Merge** never receive `LINEAR_API_KEY` (see the full boundary in [Linear tracker](linear.md#strict-linear_api_key-security-boundary)).
3. **Continue Drain** starts your workflow again. Its token can start workflows and nothing else.

### Setup

Draining is off until you do all of this:

1. Set `stack.mode` to `"github-native"` and `stack.autoDrain` to `true` in the runner config. The tracker must be `github-issues` or `linear`.
2. Give the delivery GitHub App (`SANDCASTLE_APP_CLIENT_ID`) the repository permission **Actions: Read and write**, then accept the change on the installation. You do this once per installation, not for every drain.
3. Pass `stack-drain: true` and your `review-app` to the delivery workflow. If `tracker.type` is `"linear"`, also pass `LINEAR_API_KEY: ${{ secrets.LINEAR_API_KEY }}` under `secrets:`.
4. Declare a `drain-count` input in your own workflow. New workflows from `sandcastle-runner init` already have it. You do not need to pass it on, because the delivery workflow reads it from the event.

```yaml
on:
  workflow_dispatch:
    inputs:
      issue: { type: string, default: "" }
      mode: { type: choice, options: [simulated, live], default: simulated }
      drain-count:
        description: Leave blank. The runner sets it when it drains a stack queue
        type: string
        default: ""
  schedule: # Optional. See "What stops a drain".
    - cron: "17 * * * *"

permissions: {}

concurrency: # One run at a time, so a scheduled run and a follow-up run never overlap.
  group: sandcastle-delivery
  cancel-in-progress: false

jobs:
  deliver:
    uses: jrpeck1989/sandcastle-runner/.github/workflows/delivery.yml@<release commit SHA>
    permissions:
      contents: read
    with:
      issue: ${{ inputs.issue }}
      mode: ${{ inputs.mode || 'live' }}
      stack-drain: true
      review-app: my-review-app
    secrets:
      # GitHub App secrets, provider secrets, and (when tracker.type is "linear"):
      # LINEAR_API_KEY: ${{ secrets.LINEAR_API_KEY }}
```

In a new project, `sandcastle-runner init --drain-after-merge --review-app <slug>` (or `sandcastle-runner init --tracker linear --drain-after-merge --review-app <slug>` for Linear) does steps 1, 3 and 4 for you and adds the workflow described next.

For Linear-specific **Drain** behaviour — including idempotent **Runner PR** URL attachments on settle, automatic post-merge reconciliation to `factory:done`, and the strict `LINEAR_API_KEY` job boundary — see [Linear tracker](linear.md).

### Start a drain when a pull request merges

A merge does not start a drain by itself. Until one runs, the PRs above the merged one wait, and GitHub does not always rebase them. If something else is merged after GitHub did rebase one, that branch is refused.

`init --drain-after-merge` adds `.github/workflows/drain-after-merge.yml`. It is off unless you ask for it, because **every merge of a runner PR can then use your model providers**: PRs that moved are reviewed again, and the next queued ticket can start.

- It runs when a runner PR (`factory/issue-…`) from the same repository merges into the default branch. Any other PR starts nothing.
- It waits a minute for GitHub's own rebase, then starts your delivery workflow with `mode: live`. If several PRs merge at once, only the last one starts a drain.
- Its job can start workflows (`actions: write`) and nothing else. It checks out no code and gets no secrets.

To switch it off, disable **Drain After Merge** on the Actions page or delete the file.

To add it to an existing project, first set up draining as above. Then run `init --drain-after-merge` in an empty folder and copy `drain-after-merge.yml` from there. Change `DELIVERY_WORKFLOW` if your delivery workflow has another file name. If that workflow asks which config file to use, add the one that has draining on to the `gh workflow run` line, for example `-f config=my-drain.config.json`.

If step 2 or the `drain-count` input is missing, the first ticket is still delivered. Continue Drain then fails and says what to add. If `stack.autoDrain` is on but `stack-drain: true` is missing, the run delivers one ticket and shows a warning.

### What stops a drain

- `stack.maxTicketsPerDrain` tickets have run. Each follow-up run carries the count in `drain-count`, and a run at the limit is refused before it claims a ticket. A value the runner cannot read is refused too.
- Nothing can start.
- A delivery failed or was cancelled, or its ticket could not be settled. A change that the independent review rejected does not stop the drain: its ticket is blocked, and the next one runs.
- You named a ticket in `issue`. That run delivers only that ticket.

A dependent ticket has to wait until the checks of its parent PR pass. If they are still running when Drain looks, the drain stops. A `schedule` trigger picks it up again later.

### Differences from a local drain

- A local drain goes on after a ticket fails its checks or needs a person. In GitHub Actions, every failed delivery stops the drain.
- A run without `drain-count` that finds a PR to restack delivers nothing itself. Its Drain job restacks, and the next run delivers.
- A rejected change is not pushed, so its commits and findings exist only in that run. The fixes it made still count. If you hand the ticket back, the work starts over with only the fixes that are left, which can be none.
- If a run fails after the review approved the change, the next run reviews the change again.
- When different providers write and review, a change request starts with a new review instead of a fix. Such a run makes at most 3 fixes. If the budget is larger, the rest is available after you hand the ticket back.
- A fix job that fails or is cancelled is charged only if its fix had started.
- Budgets are stored in git refs under `refs/sandcastle/repair-state/`, one per ticket. They are not branches. Do not delete them.
- The last head the runner published for each branch is saved in the same way, under `refs/sandcastle/published/`. See [When GitHub rebases a stack itself](#when-github-rebases-a-stack-itself).

## Restacking rewrites the branch

This is the only place where the runner force-pushes. These rules protect your commits:

- The push is refused if anybody pushed to the branch in the meantime (`--force-with-lease`).
- The same push saves the old commits on a branch named `factory/recovery/<branch>/restack-<commit>`. The runner never deletes these branches.
- On a conflict, nothing is pushed. The ticket gets `factory:blocked`, and the PRs above it stay as they were.
- A branch with its own merge commits is not replayed, because GitHub stacks need a linear history. Rebase it by hand.

An independent approval covers one exact base and head commit. A restack changes both, so every restacked PR is reviewed again. Each review counts towards `maxTicketsPerDrain`.

### The pull request description after a restack

If the review approves the moved commits as they are, no agent has changed the work, so the title and description still fit. The runner does not call the `pr-writer` model. Publish reads the description from GitHub just before it writes, and refreshes only the runner's own evidence:

- the check result, independent review and pipeline run bullets in `## Checks`. A `Not checked:` bullet stays as it is
- the two collapsed blocks: "Changed files, diff stat, and reviewed commits" and "Pipeline review record"

Everything else stays, including your edits, notes you add behind an evidence bullet, and closing keywords such as `Closes #12` that you add yourself. Text you type inside one of the two collapsed blocks is replaced, unless it is a `<details>` block of its own. If you removed or rewrote a runner part, the runner leaves your text alone and adds the current evidence again. If the description is too long, the collapsed blocks are shortened or left out, never your text.

If an implementer or a fix agent ran, the description is written again and replaces the old one, title included. That is also what happens when the branch has no open pull request yet.

## When GitHub rebases a stack itself

When you merge the bottom PR of a stack, GitHub points the next PR at the merged-into branch and force-pushes a rebase of it. That rebase drops empty commits, and the runner's base record is one. The record says where a ticket's own commits begin, so the runner has to prove that in another way before it goes on.

Each time the runner publishes or restacks a branch, it saves that head under `refs/sandcastle/published/<branch>`. When a branch has no base record, the runner replays the saved commits onto the branch's base and compares the result with what is there now. The files, author, author date and message of every commit must be the same. If they are, it restores the base record, saves GitHub's version on a recovery branch, and has the PR reviewed again. The old approval is never reused.

GitHub does not always rebase the next PR by itself. If it did not, the base record is still there and the next drain restacks the branch as usual. You can also press **Rebase stack** on the PR. That drops the base record too, and can put an empty copy of the merge commit in front of the ticket's commits. The runner leaves such a copy out, but only if it changes no file and has the same author, author date and message as a merge commit that reached the base after the ticket was last published.

The ticket gets `factory:blocked`, and nothing is pushed, when:

- anybody added, removed or edited a commit, even an empty one or only its message. GitHub's copy of a merge commit, described above, is the only exception
- the branch still holds commits of the PR below it
- the branch does not sit on the current commit of its base, for example because something else was merged after GitHub's rebase. In a taller stack, sitting on the commit that the runner itself just moved the PR below away from is fine
- there is no saved head, because the PR was last published by a runner version that did not save one

Look at the branch. If it is what you want and sits on its current base, hand the ticket back: the runner then accepts it as it is and has it reviewed. If the base moved on, rebase the branch first.

This works the same on your machine and in GitHub Actions. Do not delete these refs.

## Formal change requests

Only a "Request changes" review from an owner, member or collaborator starts a fix. Ordinary comments, "Comment" reviews and bot reviews are ignored.

Each review has its own budget, separate from `maxFixCycles`. If the branch moved after the review, the runner checks whether the request is already answered before it changes anything. When the budget runs out, the ticket gets `factory:blocked` and a handover comment that lists what is still open.

## Handing a ticket back

Remove `factory:blocked` to hand a ticket back. A spent budget stays spent:

- **Branch unchanged:** the ticket is blocked again without any model call.
- **You pushed a fix:** the runner checks and reviews your commits. It makes no further fixes of its own.
- **You submitted a new "Request changes" review:** that review gets a new budget.

The ordinary review budget returns to zero only after an independent approval.

On your machine, budgets are stored in one file per ticket, separate from checkpoints. Keep that directory between runs. If a file is damaged, the pass stops instead of starting a new budget.
