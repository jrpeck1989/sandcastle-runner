# Local runs, alerts, and the run ledger

## Install the CLI

The runner is not published to npm. Install it from GitHub, pinned to a commit. npm builds the CLI on install. The first time, npm 11 warns that the package has an install script (`prepare: npm run build`). You can approve it with `npm install-scripts approve sandcastle-runner`.

> **Do not run `npm install sandcastle-runner` or `npx sandcastle-runner`.** The name `sandcastle-runner` on the npm registry belongs to an unrelated package.

Pick one:

```sh
# One-off, no install. Works in any repository, Node or not.
npx -y 'github:jrpeck1989/sandcastle-runner#<commit-sha>' doctor --profile local

# As a dev dependency of a Node project.
npm install --save-dev 'github:jrpeck1989/sandcastle-runner#<commit-sha>'
npx sandcastle-runner doctor --profile local

# Globally. `npm install -g github:...` fails to build (npm runs the build with
# the global flag still set), so pack it first and install the tarball.
npm pack 'github:jrpeck1989/sandcastle-runner#<commit-sha>'
npm install -g ./sandcastle-runner-*.tgz
```

You need Node 24.11 or later. Use the same commit SHA your caller workflow pins (the one you passed to `init --runner-ref`), so local and CI runs use the same code.

## Run one ticket on your own machine

```sh
export SANDCASTLE_CLAUDE_SUBSCRIPTION_TOKEN=...  # or SANDCASTLE_CLAUDE_API_KEY; the credential of each harness your roles use
export GITHUB_TOKEN=...                # optional for non-GitHub trackers; reads open pull requests and opens the new one
sandcastle-runner run --profile local --ticket 42 --runtime docker
```

This is the same engine CI uses: preflight, implement, check, independent review, fix, pull request. It calls real models and costs real money. No GitHub App is needed.

You need a clone whose `origin` you can push to, Docker or Podman running, a `checks.command`, and the sandbox image already on the machine. The command checks all of this before it calls a model.

| What | Where it goes |
| --- | --- |
| Your git login | Only the runner's own git commands |
| `GITHUB_TOKEN` / `GH_TOKEN`, `LINEAR_API_KEY` | Only the runner process. Never a container |
| A model credential | Only the container of the role that uses it |

Things to know:

- **No approval check.** A personal token opens the pull request but never writes the independent review check. A person decides what happens next, and stacked tickets do not move on by themselves.
- **No GitHub token or repository:** the run stops after the review. Set the token and run the same command again to open the pull request.
- **Network limits are not enforced.** `provider-only` and `custom` egress need a restricted network that a local machine does not have. The run warns you. `none` is enforced.
- **Interrupting:** press Ctrl-C once to stop the container and hand the ticket back as blocked. Press it twice to quit at once.
- **After a crash,** run the same command again. State is kept in `~/.local/state/sandcastle-runner/` (or `$XDG_STATE_HOME`, or `--state-dir`).
- **Your clone:** the runner fetches with `--prune` and keeps its own refs under `refs/factory/`. It does not touch your working tree, except for ticket files when you use the `local-markdown` tracker.
- **Linux:** build the image with `--build-arg AGENT_UID=$(id -u) --build-arg AGENT_GID=$(id -g)`, so the container user owns the files it writes.

### Linear tickets with code on GitHub

Set both `LINEAR_API_KEY` and `GITHUB_TOKEN` (or `GH_TOKEN`). The runner then reads pull requests, checks, reviews, and **GitHub Native Stack**s from GitHub, exactly as it does for GitHub Issues, and idempotently attaches published **Runner PR** URLs back to Linear. Dependent tickets stack on approved **Runner PR**s in `branch` and `github-native` mode; you do not need `tracker.lightweightStack`.

- **Team discovery and ticket IDs:** Omit `tracker.teamKey` in a single-team workspace to auto-discover it, or set `tracker.teamKey` / `LINEAR_TEAM_KEY` in a multi-team workspace. Pass the full prefixed ticket ID to `--ticket` (for example `--ticket ENG-250`).
- **`preview` with only `LINEAR_API_KEY`** still works. It reports pull requests and stacks as an evidence gap, so no ticket is shown as ready to start.
- **`preview` finds the repository** from `--repo`, then `GITHUB_REPOSITORY`, then the `origin` remote.
- **Without a GitHub token or repository:** a local run stops after review (unlike live GitHub Actions, which refuses to claim without both).

For the full Linear reference — including branch naming, CI `LINEAR_API_KEY` job boundaries, PR attachments, and automatic post-merge `factory:done` reconciliation — see [Linear tracker](linear.md).

### Read-only mounts

```json
{ "container": { "mounts": [{ "source": "~/.cache/my-tool", "target": "/opt/cache" }] } }
```

Mounts are read-only unless you set `"readOnly": false`. `source` may start with `~` or be relative to the repository. Set `roles.<role>.container.mounts` to give one role different mounts. Check containers get no mounts. Independent reviews also get the `node_modules` that the passed check installed for the same commit, always read-only, unless the commit tracks its own `node_modules` or you mount something there yourself. Do not mount directories that hold credentials: the agent can read them.

## Alerts

Alerts go out when a pull request is published and when a ticket is handed back as blocked. Known secrets are removed first. An alert that fails is reported as a warning and never changes the run.

```json
{
  "notifier": {
    "targets": [
      { "type": "github-summary" },
      { "type": "webhook", "urlEnv": "ALERT_WEBHOOK_URL", "headerEnv": { "Authorization": "ALERT_WEBHOOK_AUTH" } },
      { "type": "local", "file": ".sandcastle/logs/alerts.log", "command": "notify-send \"$SANDCASTLE_ALERT_TITLE\" \"$SANDCASTLE_ALERT_MESSAGE\"" }
    ]
  }
}
```

Webhooks must use HTTPS. The `local` command also gets the alert as JSON on standard input. `sandcastle-runner publish` sends alerts too, but skips `command`, because that stage holds a write token.

## Run ledger

Two optional commands can record each run in a system of your own. Each gets one JSON document on standard input.

```json
{ "bookend": { "enabled": true, "beginCommand": "./ledger.sh", "endCommand": "./ledger.sh", "env": ["LEDGER_TOKEN"] } }
```

`runId` links the two calls. The `end` document has the outcome, the reasons, token usage and reported cost per harness, and references to the branch, commit, and pull request. `end` runs whenever `begin` succeeded, including for blocked and failed runs. If `begin` fails, the run carries on with a warning and `end` is not called. A run killed outright (`kill -9`, power loss) cannot send `end`.

The commands see only `PATH`, a temporary `HOME`, and the variables named in `env`.

Simulated runs send no alerts and write no ledger entries.
