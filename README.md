# sandcastle-runner

Reusable, multi-harness Sandcastle execution platform for issue-to-PR delivery across GitHub Actions and local sandboxes.

## Pull request descriptions

By default (`prCopyMode: "llm"`), the final step before publishing runs a small, read-only `pr-writer` model to write the pull request title and description in the six-section `make-a-pr` format:

1. **Why** — the problem or gap that existed before, ending with a neutral ticket reference (`Ref:` / `Relates to`, never automatic issue-closing keywords).
2. **What shipped** — at most six bullets naming capabilities rather than files.
3. **Checks** — filled in by the runner from its own verified check result, independent review approval, and commit SHAs, always with an honest `Not checked:` line.
4. **Test it yourself** — manual verification steps with `Expect:` lines using the branch name (`git fetch origin && git checkout <branch>`), split under only the applicable headings (`Command line`, `UI`, `GitHub and admin consoles`) and marked "Not run by the author" unless run by the runner; if none apply, one line names the automated check.
5. **Decisions needed** — lettered options with the recommendation first, or `None. This can merge once reviewed.`
6. **Risk** — one-way or two-way door and blast radius.

Changed files, diff stat, reviewed commit SHAs, and the pipeline review record are appended in collapsed `<details>` blocks at the bottom. Model text is treated as untrusted: secrets are redacted before truncation, `@name` mentions are defused, raw `<details>`/`<summary>` tags are escaped, and collapsed blocks shrink before the six sections when space is short.

If the `pr-writer` model fails, times out, or returns the wrong section shape, the run is not blocked — the runner publishes the deterministic six-section version (stating plainly which parts could not be written) and records a warning. If the `pr-writer` mutates any file in its read-only checkout, the run still stops without publishing. Resumed runs reuse the saved description without calling the model again. A pull request that was only restacked and reviewed again keeps its title and description, your edits included; see [GitHub Native Stacks](docs/native-stacks.md#the-pull-request-description-after-a-restack).

### Default `pr-writer` models

When `roles["pr-writer"]` is omitted, the runner automatically picks the small model for the **implementing agent's provider** and inherits the implementing agent's `credentialMode` (`subscription` or `api-key`), so no extra provider credential is needed:

| Implementing agent runs on | Small model | Model ID |
| --- | --- | --- |
| Claude Code (`claude-code`) | Claude Haiku 5.5 | `claude-haiku-5-5` |
| Codex (`codex`) | GPT-6 Luna | `gpt-6-luna` |
| Antigravity (`antigravity`) | Gemini 4 Hydrogen | `gemini-4-hydrogen` |
| OpenCode / OpenRouter (`opencode`) | DeepSeek V4.1 Flash | `openrouter/deepseek/deepseek-v4.1-flash-1017` |

Both `sandcastle-runner doctor` and `sandcastle-runner preflight` validate and probe the `pr-writer` role so missing credentials or unverified models fail fast before work starts.

### Turning the PR writer model off (or overriding it)

To disable the `pr-writer` model call and use the deterministic six-section format directly, set `prCopyMode` to `"deterministic"` in `sandcastle-runner.config.json`:

```json
{
  "schemaVersion": 1,
  "prCopyMode": "deterministic"
}
```

To use a different model for pull request copy while keeping `prCopyMode: "llm"`, configure `roles["pr-writer"]` in `sandcastle-runner.config.json`:

```json
{
  "schemaVersion": 1,
  "prCopyMode": "llm",
  "roles": {
    "pr-writer": {
      "preset": "claude-haiku"
    }
  }
}
```

## Dependent tickets in GitHub Actions

When a ticket depends on another ticket whose pull request is still open, Plan & Claim only builds on that pull request once its own checks pass and the independent review GitHub App has approved its head commit.

To enable this in a workflow that calls `.github/workflows/delivery.yml`, pass `review-app` under `with:`:

```yaml
    with:
      config-path: sandcastle-runner.config.json
      issue: ${{ inputs.issue }}
      mode: ${{ inputs.mode }}
      review-app: my-review-app
```

- **`review-app` is the review App's URL slug, not a secret.** Plan & Claim only uses the slug to verify which App created the approval check run and never holds the review App's Client ID or private key.
- **Where to find the App's slug:** Open the review App's settings page on GitHub (**Settings → Developer settings → GitHub Apps → \<your review App\>** for a personal account or an organisation). The slug is the last segment of the settings URL (`https://github.com/settings/apps/<slug>` or `https://github.com/organizations/<org>/settings/apps/<slug>`) and of the App's public page (`https://github.com/apps/<slug>`). Use that lowercase slug—not the display name, App ID, or Client ID.
- **Custom check name:** If you pass `review-check-name` to `delivery.yml`, both Plan & Claim and Report use it.
- **Pull request checks are required:** A pull request with no checks of its own cannot be built on, even after the independent review approves it. The runner treats "no checks" as not ready yet, so a repository with no pull request checks (GitHub Actions check runs or commit statuses on pull requests) cannot use dependent tickets on open pull requests.

## Main Branch protection (fail-closed with explicit dual opt-out)

By default, live CI runs (`Plan & Claim` for both `github-issues` and `linear`, plus live CI `preflight`) and `sandcastle-runner doctor` require the **Main Branch** to be protected (`GITHUB_REF_PROTECTED=true`, required human PR review, no bypasses, no force-pushes or deletions, and `allow_auto_merge` disabled).

For repositories that cannot enable GitHub branch protection or rulesets (such as private repos on GitHub Free), you can opt out explicitly by enabling **both** gates:

1. `"allowUnprotectedDefaultBranch": true` in `sandcastle-runner.config.json` (defaults to `false`).
2. `allow-unprotected-default-branch: true` on the `.github/workflows/delivery.yml` workflow call (defaults to `false`), or `--allow-unprotected-default-branch` for CI live `preflight`.

Requiring both in CI ensures neither a stray config edit on an unprotected branch nor an accidental workflow dispatch alone disables protection — setting only one still fails closed. When both are set, missing, plan/permission HTTP 403, and partial/weak branch protection findings are downgraded to prominent stdout and `GITHUB_STEP_SUMMARY` warnings (rate-limit 403s and non-403 API errors still fail closed), while `GITHUB_REF === refs/heads/<default-branch>`, allowed events, `GITHUB_ACTOR`, `RUNNER_DEBUG !== "1"`, zero direct pushes to the **Main Branch**, and `allow_auto_merge: false` (whenever readable; omitted `allow_auto_merge` warns explicitly) remain strictly enforced. See [Main Branch protection](docs/github-issues.md#main-branch-protection) and [Linear tracker](docs/linear.md).

## Docs

- [Issue trackers (overview, shared concepts, and `local-markdown`)](docs/issue-trackers.md)
  - [GitHub Issues tracker](docs/github-issues.md)
  - [Linear tracker](docs/linear.md)
- [Install the CLI from GitHub, local runs, alerts, and the run ledger](docs/local-runs.md). The runner is not on npm, and the `sandcastle-runner` name there is an unrelated package.
- [Container images](docs/container-images.md)
- [Live model preflight (manual and weekly)](docs/live-preflight.md)
- [GitHub Native Stacks and queue draining](docs/native-stacks.md)
