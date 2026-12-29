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

For consumer repositories running the `preflight` CLI or bundled `preflight` action stage in CI on an unprotected default branch, the same dual opt-out applies as in the **Delivery Workflow**: set **both** `allowUnprotectedDefaultBranch: true` in `sandcastle-runner.config.json` **and** `--allow-unprotected-default-branch` (CLI) or `allow-unprotected-default-branch: "true"` (action input). Setting only one still fails closed, and `GITHUB_REF === refs/heads/<default-branch>`, allowed events, confirmation, `RUNNER_DEBUG !== "1"`, and zero GitHub credentials remain strictly enforced.

## Running it by hand

Actions tab → **Live Model Preflight** → **Run workflow**, on the default branch. Choose:

- `provider`: one of the four providers above;
- `check`: `live` sends a real probe. `missing-access` and `unavailable-model` prove the failure paths;
- `require-verified-models`: refuse model IDs not yet marked verified;
- `config-path`: optional path to `sandcastle-runner.config.json`;
- `confirm`: type `run live preflight` exactly.

## Codex on a ChatGPT Business token

Codex runs on a **Codex access token**, stored as `SANDCASTLE_CODEX_SUBSCRIPTION_TOKEN` in the `sandcastle-codex` environment. The runner passes it to the container as `CODEX_ACCESS_TOKEN`.

1. Select the intended ChatGPT Business or Enterprise workspace. In [Permissions & roles](https://chatgpt.com/admin/permissions), a workspace owner can check that you have local Codex access and permission to create tokens. Depending on the interface, the latter appears under **Access tokens** or **Codex Local**. See [OpenAI's access token guide](https://learn.chatgpt.com/docs/enterprise/access-tokens).
2. Open [Access tokens](https://chatgpt.com/admin/access-tokens). If you land in the admin console, confirm the workspace name. Select **Create**, name the token `sandcastle-runner-preflight`, choose only **Codex** if scopes appear, and set a short expiry allowed by your workspace.
3. Copy the token before closing the dialog. From the repository root, run `gh secret set SANDCASTLE_CODEX_SUBSCRIPTION_TOKEN --env sandcastle-codex` and paste it at the hidden prompt. Record the expiry. To rotate it, replace the secret, run a manual preflight, then revoke the old token.

If **Continue in ChatGPT** opens the same page again, check the failed `workspace-bound` response in your browser's Network panel. A `401` with `phone_verification_required` means OpenAI requires phone verification. [Codex sign-in can prompt for it](https://help.openai.com/en/articles/8983040-what-does-phone-verification-look-like). If prompted, complete verification with the same account and retry token creation.

If no prompt appears or [the loop persists](https://community.openai.com/t/cannot-create-access-token-again/1413093?page=2), give [OpenAI Support](https://help.openai.com/en/articles/6614161-how-can-i-contact-support) the time, time zone and error code. Share a sanitized network trace only through the private support case. Keep tokens and traces out of GitHub issues.

- **Do not also set `SANDCASTLE_CODEX_API_KEY`.** Having both credentials set is refused as ambiguous access.
- **Manual only.** `codex` is deliberately left out of `SANDCASTLE_SCHEDULED_PREFLIGHT_PROVIDERS`, so the weekly run never uses the token.

`sandcastle-runner.config.json` sets `registry.harnesses.codex.defaultCredentialMode` to `subscription`. Without it, a Codex preflight assumes API-key billing and fails with a billing-mode mismatch, because the preflight never guesses the billing mode from whichever secret is present.

## Antigravity on a personal subscription

Antigravity can run on a personal Google subscription instead of a Gemini API key. The credential is the sign-in file that `agy login` writes, stored as `SANDCASTLE_ANTIGRAVITY_SUBSCRIPTION_TOKEN`. The runner passes it to the container as `ANTIGRAVITY_OAUTH_TOKEN`.

1. On a Linux machine with `agy` 1.6.0, run `agy login --no-browser` and finish the sign-in.
2. Store the file, base64-encoded, in the `sandcastle-antigravity` environment:

   ```sh
   base64 < ~/.gemini/antigravity-cli/antigravity-oauth-token-unified | tr -d '\n' |
     gh secret set SANDCASTLE_ANTIGRAVITY_SUBSCRIPTION_TOKEN --env sandcastle-antigravity
   ```

   The file's raw JSON works too. Base64 needs no quoting in a shell or a `.env` file.
3. Set `registry.harnesses.antigravity.defaultCredentialMode` to `subscription` in `sandcastle-runner.config.json`, or set `credentialMode` on each role that uses Antigravity.
4. Run a manual preflight.

Things to know:

- **Treat the file like a password.** It holds a refresh token for your Google account that keeps working until you revoke it. The agent runs with it inside its container and can read it, as it can any model credential. To revoke it, remove Antigravity from [your Google account's connections](https://myaccount.google.com/connections), then sign in again and replace the secret.
- **It does not need refreshing.** `agy` renews its one-hour access token in each container, and the stored refresh token stays the same.
- **Do not also set `SANDCASTLE_ANTIGRAVITY_API_KEY`.** Having both is refused as ambiguous access. A Gemini API key in the subscription slot, or a sign-in file in the API key slot, is refused too.
- **Network.** With `provider-only` egress, each mode allows only its own hosts. An API key uses `generativelanguage.googleapis.com`. A subscription uses `oauth2.googleapis.com`, `www.googleapis.com`, and `daily-cloudcode-pa.googleapis.com`. Setting `registry.harnesses.antigravity.defaultEgressHosts` replaces the list for both modes.
- **After moving the `agy` pin,** run a live preflight. The sign-in files are undocumented and can change between versions.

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
