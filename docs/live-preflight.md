# Live model preflight

The **Live Model Preflight** workflow (`.github/workflows/live-preflight.yml`) sends one short real prompt to an AI model provider. It proves two things before a real delivery depends on them:

- the provider credential works;
- the model ID is answered by the model it claims to be.

Each provider runs in its own job, inside its own GitHub environment. That environment holds only that provider's credential:

| Provider | Environment |
| --- | --- |
| `claude-code` | `sandcastle-claude` |
| `codex` | `sandcastle-codex` |
| `antigravity` | `sandcastle-antigravity` |
| `opencode` | `sandcastle-opencode` |

No job ever holds two providers' credentials, and no job holds a GitHub write token or a GitHub App key.

## Before it can run: protect the default branch

Every run, manual or scheduled, must start from the default branch, and that branch must be **protected** (a branch protection rule or a ruleset that targets it). If it is not, the first job refuses the run and no provider environment is touched.

## Running it by hand

Actions tab → **Live Model Preflight** → **Run workflow**, on the default branch. Choose:

- `provider`: one of the four providers above;
- `check`: `live` sends a real probe. `missing-access` and `unavailable-model` prove the failure paths;
- `require-verified-models`: refuse model IDs not yet marked verified;
- `config-path`: optional path to `sandcastle-runner.config.json`;
- `confirm`: type `run live preflight` exactly.

## Codex on a ChatGPT Business token

Codex runs on a **Codex access token**, stored as `SANDCASTLE_CODEX_SUBSCRIPTION_TOKEN` in the `sandcastle-codex` environment. The runner passes it to the container as `CODEX_ACCESS_TOKEN`.

- **Where it comes from.** Only ChatGPT Business and Enterprise workspaces can create one. Sign in at `chatgpt.com` in the workspace, then go to `https://chatgpt.com/admin/access-tokens` → **Create** → tick the **Codex** scope. A personal Plus or Pro login has no such token. The token saved by `codex login` lasts only 10 days and is a different kind of credential. See [OpenAI's access token docs](https://developers.openai.com/codex/enterprise/access-tokens).
- **If you can't create one.** A workspace owner must turn on "Allow users to create personal access tokens" and "Allow members to use Codex access tokens" at `https://chatgpt.com/admin/permissions`. Create the token on `chatgpt.com`, not on `admin.openai.com`.
- **It expires.** You choose the expiry when you create it, and this repo uses 90 days. When it expires, a Codex preflight fails with an access error. Create a new token and replace the secret: `gh secret set SANDCASTLE_CODEX_SUBSCRIPTION_TOKEN --env sandcastle-codex`.
- **CLI version.** The Codex scope needs Codex CLI 0.138.0-alpha.6 or later. The image pins a newer version.
- **Do not also set `SANDCASTLE_CODEX_API_KEY`.** Having both credentials set is refused as ambiguous access.
- **Manual only.** `codex` is deliberately left out of `SANDCASTLE_SCHEDULED_PREFLIGHT_PROVIDERS`, so the weekly run never uses the token.

`sandcastle-runner.config.json` sets `registry.harnesses.codex.defaultCredentialMode` to `subscription`. Without it, a Codex preflight assumes API-key billing and fails with a billing-mode mismatch, because the preflight never guesses the billing mode from whichever secret is present.

## Weekly scheduled run

The workflow also runs every Monday at 06:00 UTC. The goal is to catch a retired model, a model ID that has drifted, or an expired key before a real delivery fails.

A scheduled run has no inputs, so:

- **Providers** come from the repository variable `SANDCASTLE_SCHEDULED_PREFLIGHT_PROVIDERS`. It is a comma-separated list, for example `claude-code,codex`. Only the four provider names above are allowed. An unknown name fails the run.
- If the variable is unset or empty, the scheduled run checks nothing. It succeeds and shows a notice saying so. This is the default, so the schedule costs nothing until you opt in.
- The check is always `live`, `require-verified-models` is `false`, and the default config path is used.
- The typed confirmation is skipped. This is the only guard a scheduled run skips: GitHub only starts it from a cron line committed to the default branch. The protected-branch check, the debug-logging check and the one-provider-per-job rule all still apply.

Set the variable in **Settings → Secrets and variables → Actions → Variables**, or from the command line:

```sh
gh variable set SANDCASTLE_SCHEDULED_PREFLIGHT_PROVIDERS --body "claude-code,codex"
```

### Things to know about scheduled runs

- **Required reviewers.** If a provider environment has required reviewers, the scheduled job waits until someone approves it, just like a manual run. Remove the reviewer rule for that environment if you want the weekly run to finish unattended.
- **Inactive public repositories.** GitHub turns off scheduled workflows in public repositories after 60 days with no repository activity. Turn the workflow back on from the Actions tab.
- **Cost.** Each selected provider gets one short prompt a week.
