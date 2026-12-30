---
name: make-a-pr
description: "Writing rules for pull request titles and descriptions a reviewer can act on fast: the problem, what shipped, checks, manual test steps split by where the reviewer runs them, decisions needed, and risk."
---

# Make a PR (Writing Rules)

## Title

Give the PR a plain-English title that names what a person can now do, such as "Preview which queued issues can run", not the files touched. Keep the ticket reference at the end, such as `(<TICKET_ID>)`. Never use GitHub automatic issue-closing keywords (`Closes`, `Fixes`, `Resolves`) in the title or body.

## The body

The reader is a reviewer who was not in the session and has a few minutes. From the body alone they must be able to do three things:

1. Say what the PR was meant to deliver.
2. Check that it works, by running or clicking something themselves.
3. Give every answer the author is waiting on.

Write for that reader. Do not add raw `<details>` HTML blocks — the runner appends the collapsed changed files, diff stat, reviewed commit SHAs, and pipeline review record at the bottom automatically.

## Template

Use these six sections, in this exact order, with these exact headings.

```markdown
## Why

<1–3 sentences. The problem or gap that existed before this PR, in plain English. End with a neutral issue reference such as "Ref: #4" or "Relates to #4" and a few words on what that issue asked for.>

## What shipped

- <A capability: what someone can now do, or what now happens, that did not before.>
- <...>

Not in this PR: <one line naming what a reader might expect here and where it lives instead. Drop the line if nothing fits.>

## Checks

- <The runner fills in the verified check command result, review approval, and commit SHAs from its own evidence.>
- Not checked: <anything unverified, simulated, or assumed, and why>.

## Test it yourself

About <N> minutes. Start with `git fetch origin && git checkout <branch>`. Manual steps below were not run by the author.

<Keep only the headings below that this PR gives the reviewer something to do under.>

### Command line

1. `<exact command>`
   Expect: <what a pass looks like: the line of output, the exit code, or the file created>.

### UI

1. Start the app with `<command>` and open <URL>.
2. <Action on a screen this PR built or changed>.
   Expect: <what you should see>.

### GitHub and admin consoles

1. Open <full URL or exact click path>.
2. <Action>.
   Expect: <what you should see>.

## Decisions needed

1. **<The question, as a question.>** I recommend A.
   - A. <Option> — <what it costs you>.
   - B. <Option> — <what it costs you>.

## Risk

**Door:** <one-way or two-way>. **Blast radius:** <who or what breaks if this is wrong>.
```

## Rules for each section

### Why

State the problem, not the solution. "The factory could claim an issue with a model it cannot reach" is a problem. "This PR adds a preflight" is a solution, and belongs in the next section.

### What shipped

- One bullet for each capability, six bullets at most, one sentence each.
- Name the capability, not the file. Write "A maintainer can preview which queued issues would run, and why each other one is skipped", not "`queue-preview.ts` now uses the six factory labels".
- A bug fix is a capability: say what went wrong before and what happens now.
- Leave file lists, diff stats, and commit SHAs out of these bullets — the runner puts them in the collapsed notes at the bottom.
- Add one small diagram, tree, or diff sketch only when it shows the change faster than the bullets do.

### Checks

- Always include the `Not checked:` bullet. Write `Not checked: nothing` only when that is true. A simulated provider, a fake server, an unverified model ID, and manual test steps that were not executed each count as not checked against the real thing.
- Do not fabricate check counts, approvals, or commit SHAs — the runner populates verified check results, review approval, and commit SHAs from its own evidence.

### Test it yourself

These are steps for the reviewer to repeat by hand. They are separate from Checks, which reports what the runner already ran.

- Start by checking out the branch by name (`git fetch origin && git checkout <branch>`), because no pull request number exists yet when the description is written.
- State once at the top of `## Test it yourself` that the manual steps were not run by the author; do not repeat a boilerplate tag on every numbered step, and never mention internal runner roles (such as "PR writer is read-only").
- Do not list unit-test commands that already ran inside the repository's verification check under `### Command line` as unrun manual steps.
- Every step has an "Expect" line. A step without one cannot fail, so it proves nothing.
- Show the new behaviour first. When the PR adds a guard or a refusal, add one step that triggers it and shows it refusing.
- Keep to the shortest path that would convince a sceptical reviewer, usually three to six steps under each heading you use. This is a demonstration, not the test suite.
- Name any setup the reviewer needs first: an environment variable, Docker running, a login, or a seeded record.

The steps are split by where the reviewer does them, because most PRs can be tested in only one or two of these places:

- **Command line** covers anything typed into a terminal: scripts, a new command's output, `curl`, `gh`.
- **UI** covers something visual that this PR built or changed: a page of the website, a dashboard, a screen of the app. Say how to start it and which URL to open, walk the reviewer through the new or changed screens, and say what they should see on each. Never put the code host or a third-party console under this heading.
- **GitHub and admin consoles** covers clicks in tools the PR did not build: starting a workflow from the GitHub Actions tab, reading a run summary, checking a repository setting, or looking at a cloud console.

Include a heading only when the PR gives the reviewer something to do under it. Leave the others out, with no placeholder.

When no heading applies, for example a PR that only changes tests or internal structure, keep `## Test it yourself` and write one line under it that says so and names the check that covers the change.

### Decisions needed

- List only what a human must answer or do: a choice the author could not make, a risk to accept, a setting only an administrator can change, or a credential to provide.
- Write each as a question with lettered options. Put the recommended option first as A, and give each option one line on what it costs.
- Mark anything that must be settled before merge with "**Blocks merge.**"
- A manual task with no choice in it goes here too, as a numbered step with its owner.
- When there are none, write "None. This can merge once reviewed."

### Risk

A two-way door can be rolled back cheaply. A one-way door cannot: it deletes data, publishes something, or commits others to a decision. Name the widest thing that could break.

## Length and language

- The body fits in roughly 250 words, not counting the test steps. Cut before you add.
- Write plain English in full sentences. Explain a term the first time you use it.
- Never use a label coined during the session, such as "F8" or "Wave A". Describe the thing instead.
- An issue link supports the text and never replaces it. Pair `Relates to #4` or `Ref: #4` with a few words on what #4 asked for. Never use automatic closing keywords (`Closes`, `Fixes`, `Resolves`).
- Do not open with a preamble such as "This PR". Start with the problem.
- Do not ping users with `@username` mentions.
