# GitHub Native Stacks and queue draining

This module is optional. It runs only when `stack.mode` is `"github-native"`. In every other mode, `runStackAutomation` returns before it reads or writes anything.

No CLI command calls it yet. Use it as a library function: `runStackAutomation` from `sandcastle-runner/core`, with the adapters from `sandcastle-runner/adapters`.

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
3. **Run one ticket.** Formal change requests come first, then PRs that need another review, then the next unblocked ticket.

The pass stops early if another run owns a ticket, or if the runner's host fails.

## Restacking rewrites the branch

This is the only place where the runner force-pushes. These rules protect your commits:

- The push is refused if anybody pushed to the branch in the meantime (`--force-with-lease`).
- The same push saves the old commits on a branch named `factory/recovery/<branch>/restack-<commit>`. The runner never deletes these branches.
- On a conflict, nothing is pushed. The ticket gets `factory:blocked`, and the PRs above it stay as they were.
- A branch with its own merge commits is not replayed, because GitHub stacks need a linear history. Rebase it by hand.

An independent approval covers one exact base and head commit. A restack changes both, so every restacked PR is reviewed again. Each review counts towards `maxTicketsPerDrain`.

## Formal change requests

Only a "Request changes" review from an owner, member or collaborator starts a fix. Ordinary comments, "Comment" reviews and bot reviews are ignored.

Each review has its own budget, separate from `maxFixCycles`. If the branch moved after the review, the runner checks whether the request is already answered before it changes anything. When the budget runs out, the ticket gets `factory:blocked` and a handover comment that lists what is still open.

## Handing a ticket back

Remove `factory:blocked` to hand a ticket back. A spent budget stays spent:

- **Branch unchanged:** the ticket is blocked again without any model call.
- **You pushed a fix:** the runner checks and reviews your commits. It makes no further fixes of its own.
- **You submitted a new "Request changes" review:** that review gets a new budget.

The ordinary review budget returns to zero only after an independent approval.

Budgets are stored in one file per ticket, separate from checkpoints. Keep that directory between runs. If a file is damaged, the pass stops instead of starting a new budget.
