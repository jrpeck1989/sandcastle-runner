# Composable Container Images

`sandcastle-runner` ships a two-tier multi-arch (`linux/amd64` and `linux/arm64`) container image strategy so both polyglot stacks and single-language repositories can consume checksum-verified, pinned coding harness CLIs without base-image lock-in.

## Architecture

1. **`harness-binaries`** ([docker/harness-binaries/Dockerfile](../docker/harness-binaries/Dockerfile)) — Minimal `FROM scratch` artifact image containing only the four pinned, checksum-verified harness binaries and their machine-readable version/checksum manifest:
   - `/usr/local/bin/claude` (Claude Code)
   - `/usr/local/bin/codex` (OpenAI Codex CLI)
   - `/usr/local/bin/agy` (Antigravity CLI)
   - `/usr/local/bin/opencode` (OpenCode CLI)
   - `/usr/local/share/sandcastle/harness-binaries.json` (source of truth: [src/data/harness-binaries.json](../src/data/harness-binaries.json))
2. **Convenience images** layered cleanly on top of `harness-binaries` with a single `COPY --from` line and zero re-downloading:
   - **`node24`** ([docker/node24/Dockerfile](../docker/node24/Dockerfile)) — `node:24-bookworm-slim`
   - **`python`** ([docker/python/Dockerfile](../docker/python/Dockerfile)) — `python:3.15-slim-bookworm`
   - **`go`** ([docker/go/Dockerfile](../docker/go/Dockerfile)) — `golang:1.27-bookworm`

> **Runtime compatibility note:** The bundled binaries target glibc-based Linux distributions (Debian, Ubuntu, and official Debian-based language images).
>
> **Antigravity needs Node.js 24 in the image.** `agy` does not print which model answered, so the runner reads it from `agy`'s conversation store with a short Node script after each run. Without Node (the `go` and `python` images do not include it), live preflight fails with a message saying so. When you move the `agy` pin, run a live Antigravity preflight, because the store's format is undocumented.
>
> **Antigravity subscriptions need a writable home directory** and `base64` in the image (part of coreutils). The runner writes the sign-in file under `$HOME/.gemini` for the length of each run. See [Antigravity on a personal subscription](live-preflight.md#antigravity-on-a-personal-subscription).

## Adopting in a Polyglot Project (`COPY --from`)

Any project with a custom toolchain (for example Node + Python + Terraform, or Node + pnpm + Prisma) keeps full control over its own base image and adds all four pinned harnesses in **one line** by pinning the published `harness-binaries` image digest:

```dockerfile
# syntax=docker/dockerfile:1
FROM ubuntu:24.04@sha256:<pinned-digest>

# Install your project toolchain (Node, Python, Terraform, etc.), git, and up-to-date ca-certificates.
RUN set -eu; \
  apt-get update; \
  apt-get install -y --no-install-recommends ca-certificates git; \
  update-ca-certificates; \
  dpkg --compare-versions "$(dpkg-query -W -f='${Version}' ca-certificates)" ge "20250419~deb12u2"; \
  rm -rf /var/lib/apt/lists/*

# Copy all pinned harness binaries (/usr/local/bin/{claude,codex,agy,opencode})
# and the manifest (/usr/local/share/sandcastle/harness-binaries.json) in one line.
COPY --from=ghcr.io/<owner>/sandcastle-runner-harness-binaries@sha256:<digest> /usr/local/ /usr/local/

# Disable background self-updates so runs stay deterministic.
ENV HOME=/home/agent \
    DISABLE_UPDATES=1 \
    DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1 \
    OPENCODE_DISABLE_AUTOUPDATE=1 \
    AGY_CLI_DISABLE_AUTO_UPDATE=true

ARG AGENT_UID=1000
ARG AGENT_GID=1000
RUN set -eu; \
  groupadd -o -g "${AGENT_GID}" agent; \
  useradd -o -u "${AGENT_UID}" -g "${AGENT_GID}" -m -d /home/agent -s /bin/bash agent; \
  mkdir -p /home/agent/workspace; \
  chown -R "${AGENT_UID}:${AGENT_GID}" /home/agent; \
  chmod -R a+rwX /home/agent

USER ${AGENT_UID}:${AGENT_GID}
WORKDIR /home/agent
ENTRYPOINT ["sleep", "infinity"]
```

When a new `sandcastle-runner` release bumps a harness CLI, consuming repositories roll it out simply by updating the pinned `@sha256:<digest>` reference.

## Using a Convenience Image Directly

Single-language repositories that need no custom Dockerfile can reference a published convenience image directly in `sandcastle-runner.config.json`:

```json
{
  "schemaVersion": 1,
  "container": {
    "runtime": "docker",
    "image": "ghcr.io/<owner>/sandcastle-runner-node24@sha256:<digest>"
  }
}
```

Replace `node24` with `python` or `go` for Python or Go repositories.

## Non-Root UID/GID Handling (GitHub Runners & Rootless Podman)

All convenience images run as non-root `USER ${AGENT_UID}:${AGENT_GID}` (default `1000:1000`) with `WORKDIR /home/agent` and pre-created `/home/agent/workspace`:

- **Rootless Podman hosts:** `@ai-hero/sandcastle`'s Podman provider defaults to `--userns=keep-id:uid=1000,gid=1000 --user 1000:1000`. The default `1000:1000` UID/GID matches out of the box with no rebuild required.
- **GitHub-hosted Ubuntu runners:** No rebuild is needed. The runner starts the container as the user who owns the checkout (`1001` on GitHub), and every user can write to `/home/agent`. If you build your own image, keep the `chmod -R a+rwX /home/agent` line.
- **Matching a custom host UID:** To make the image's own user match yours, pass your UID and GID at build time:

  ```sh
  docker build \
    --build-arg HARNESS_BINARIES_IMAGE="ghcr.io/<owner>/sandcastle-runner-harness-binaries@sha256:<digest>" \
    --build-arg AGENT_UID="$(id -u)" \
    --build-arg AGENT_GID="$(id -g)" \
    -f docker/node24/Dockerfile \
    -t my-project-sandbox:local .
  ```

  Because group/user creation uses `-o` (`--non-unique`), host runner GIDs that collide with Debian system GIDs never fail the image build.

## CA Certificate Hygiene (eMudhra Revocation)

Every convenience Dockerfile refreshes `ca-certificates`, runs `update-ca-certificates`, and enforces:

```sh
dpkg --compare-versions "$(dpkg-query -W -f='${Version}' ca-certificates)" ge "20250419~deb12u2"
```

This guarantees that compromised eMudhra intermediate certificates are revoked inside every sandbox container.

## Updating Pinned Harness Versions

1. Verify the upstream release checksums (`sha256` for all binaries, plus upstream `sha512` where published, such as `agy`) for both `linux/amd64` and `linux/arm64`.
2. Update [src/data/harness-binaries.json](../src/data/harness-binaries.json) and [docker/harness-binaries/Dockerfile](../docker/harness-binaries/Dockerfile) together.
3. Run `npm run check` to verify manifest schema validation, Dockerfile/manifest checksum parity, workflow invariants, and public-repo hygiene.
4. Open a pull request; `.github/workflows/container-images.yml` runs a multi-arch (`linux/amd64,linux/arm64`) dry-run build of `harness-binaries` and all three convenience images with zero secrets before merge.
