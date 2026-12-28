# Sandcastle Runner

An automated issue-to-pull-request delivery platform that implements, checks, independently reviews, and stacks pull requests for tracked tickets while leaving merge decisions to humans.

## Language

### Delivery Pipeline

**Delivery Workflow**:
One end-to-end automated execution for a single ticket, running from planning and claiming through publishing, independent review reporting, settling the ticket, and optionally triggering a **Drain**.
_Avoid_: Pipeline, delivery pass

**Workflow Job**:
An isolated execution step within a **Delivery Workflow** (`Plan & Claim`, **Engineer**, `Publish`, `Report`, `Save Fix Budget`, `Settle Ticket`, `Drain Stack Queue`, `Continue Drain`), each granted only the credentials required for its own responsibility.
_Avoid_: Workflow stage, job stage

**Engineer**:
The **Workflow Job** (or provider-separated set of jobs) where sandboxed AI models implement changes, run verification checks, perform independent review, apply fixes, and draft pull request copy with no repository or tracker credentials.

**Agent Role**:
A single responsibility assigned to a model inside **Engineer** — implementing (`implement`), independently reviewing (`review`), fixing findings (`fix`), or drafting pull request copy (`pr-writer`).
_Avoid_: Agent stage, model stage

**Checkpoint**:
Saved crash-recovery progress for a **Delivery Workflow** bound to an exact ticket, **Base Branch**, head commit, and policy, invalidated whenever any of those change.
_Avoid_: Repair state

**Ticket Stage**:
The ticket's external ownership state in the issue tracker (queued, active, awaiting human, or **Blocked**), updated in parallel as a **Delivery Workflow** progresses.
_Avoid_: Workflow stage

### Branches & Bases

**Main Branch**:
The repository's primary production branch (typically `main`) that every **Stack** is rooted on and from which live runs are triggered. Live CI runs require it to be protected unless the dual opt-out (`allowUnprotectedDefaultBranch: true` in config and `allow-unprotected-default-branch: true` on the workflow call) is enabled; auto-merge and direct runner pushes remain forbidden either way.
_Avoid_: Default branch, trunk branch

**Base Branch**:
The exact branch and commit a ticket's work builds on — either the **Main Branch** or the head of the parent **Runner PR** at a **Stack Tip**.
_Avoid_: Target branch, parent ref

**Base Marker Commit**:
An empty first commit placed directly on top of the **Base Branch** before any ticket commits, stamping the ticket and exact base so the runner can bound the ticket's own commits, detect **Base Drift**, and reject tampered history.
_Avoid_: Base record, base commit, starter commit

**Base Drift**:
A mismatch between the base recorded in a branch's **Base Marker Commit** (or **Checkpoint**) and the current commit of its **Base Branch**, requiring a **Restack** before work can resume or be approved.

**Recovery Branch**:
A permanent backup branch holding a **Runner PR**'s previous commits before a **Restack** rewrites it, ensuring no work is ever lost.

### Pull Requests, Stacking & Draining

**Runner PR**:
A pull request opened and owned by the runner for a tracked ticket, eligible for **Restack**, **Stack** registration, automated repair, and dependent stacking.
_Avoid_: Factory PR, Sandcastle PR, agent PR

**Human PR**:
Any pull request not created and owned by the runner, left untouched by stacking, **Restack**, and **Drain** automation.

**Stack**:
A strictly linear chain of open **Runner PR**s rooted on the **Main Branch**, where each pull request builds on the one directly below it. A single standalone **Runner PR** counts as a **Stack** of one against stack limits.

**GitHub Native Stack**:
A **Stack** of two or more open **Runner PR**s registered with GitHub's native stacks feature.

**Stack Tip**:
The topmost open **Runner PR** in a **Stack** — the only layer a new dependent ticket may build on.

**Restack**:
Replaying an open **Runner PR**'s own commits onto the current commit of its **Base Branch** (parents first), saving a **Recovery Branch**, updating the pull request's base, and clearing its prior **Independent Approval** so it is reviewed again.

**Independent Approval**:
A fresh-context review sign-off posted by the dedicated review identity for one exact **Runner PR**, **Base Branch** commit, and head commit, required before dependent work may build on that pull request.

**Formal Change Request**:
A formal "Request changes" review submitted by a trusted human on a **Runner PR** (excluding ordinary comments and bot reviews), which takes top queue priority and receives its own fix budget.

**Factory Constraints**:
Explicit per-ticket rules in a ticket description that override default stacking behaviour, such as requiring a specific blocker to merge into the **Main Branch** before the ticket can start.

**Drain**:
An automated pass over the queue that tidies open **Stack**s (via **Restack** and **GitHub Native Stack** registration) and runs eligible tickets one at a time up to a configured limit — spanning a chain of follow-up **Delivery Workflow** runs in CI, and never merging pull requests.
_Avoid_: Batch run, merge queue

**Drain After Merge**:
A trigger workflow that starts a live **Drain** shortly after a **Runner PR** merges into the **Main Branch**, so stacked pull requests above it are restacked and re-reviewed automatically.

### Stopping & Recovery

**Blocked**:
A **Ticket Stage** meaning the runner had to stop on a ticket because of something it cannot resolve on its own (such as exhausted fix cycles, a sandbox failure, a restack conflict, or an unresolvable technical/specification problem) and requires human intervention.
_Avoid_: Parked, paused

**Waiting**:
A queued, healthy ticket that cannot start yet because of an upstream condition — such as an open dependency, pending checks on a parent **Runner PR**, an ancestor **Restack**, or full **Stack** limits — and resumes automatically once that clears.
_Avoid_: Blocked, parked

**Parked**:
A ticket deliberately held out of automated execution by a human for later, distinct from a runner-stopped **Blocked** ticket or a queued **Waiting** ticket.
_Avoid_: Blocked

**Handoff**:
The structured explanation posted on a ticket when the runner stops as **Blocked**, detailing why it stopped, what remains open, and what a human needs to do next.
_Avoid_: Handover

**Hand Back**:
Returning a **Blocked** ticket to the runner for another attempt by clearing its blocked state, without resetting any spent fix budget recorded in its **Repair State**.

**Repair State**:
A durable per-ticket record of spent fix budgets, pending re-reviews after a **Restack**, and stop history that survives **Checkpoint** invalidation and branch rewrites.
_Avoid_: Checkpoint
