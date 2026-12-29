# syntax=docker/dockerfile:1

# Thin Go convenience image layered cleanly on top of harness-binaries.
# Reuses pinned, checksum-verified harness CLIs without re-downloading them.
ARG HARNESS_BINARIES_IMAGE=sandcastle-runner-harness-binaries:local
FROM ${HARNESS_BINARIES_IMAGE} AS harness-binaries

FROM golang:1.27-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e

LABEL org.opencontainers.image.title="sandcastle-runner-go" \
      org.opencontainers.image.description="Go 1.27 convenience sandbox image layered on sandcastle-runner harness-binaries." \
      org.opencontainers.image.licenses="Apache-2.0"

# Install/refresh system dependencies. ca-certificates must be >= 20250419~deb12u2
# to block compromised eMudhra intermediates.
RUN set -eu; \
  apt-get update; \
  apt-get install -y --no-install-recommends ca-certificates git; \
  update-ca-certificates; \
  dpkg --compare-versions "$(dpkg-query -W -f='${Version}' ca-certificates)" ge "20250419~deb12u2"; \
  rm -rf /var/lib/apt/lists/*

# Compose all pinned harness binaries and version manifest in one line.
COPY --from=harness-binaries /usr/local/ /usr/local/

# Keep pinned harness CLIs deterministic and point Go caches into the non-root home.
ENV HOME=/home/agent \
    GOPATH=/home/agent/go \
    GOCACHE=/home/agent/.cache/go-build \
    GOMODCACHE=/home/agent/go/pkg/mod \
    PATH="/home/agent/go/bin:/home/agent/.local/bin:${PATH}" \
    DISABLE_UPDATES=1 \
    DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1 \
    OPENCODE_DISABLE_AUTOUPDATE=1 \
    AGY_CLI_DISABLE_AUTO_UPDATE=true

# Align non-root UID/GID for both rootless Podman (default 1000:1000 keep-id)
# and GitHub-hosted Ubuntu runners. The container runs as whichever user owns the
# checkout (1001 on GitHub), so the home directory is writable by every user.
ARG AGENT_UID=1000
ARG AGENT_GID=1000
RUN set -eu; \
  groupadd -o -g "${AGENT_GID}" agent; \
  useradd -o -u "${AGENT_UID}" -g "${AGENT_GID}" -m -d /home/agent -s /bin/bash agent; \
  mkdir -p /home/agent/workspace /home/agent/.local/bin /home/agent/go/bin /home/agent/go/pkg/mod /home/agent/.cache/go-build; \
  chown -R "${AGENT_UID}:${AGENT_GID}" /home/agent; \
  chmod -R a+rwX /home/agent

USER ${AGENT_UID}:${AGENT_GID}
WORKDIR /home/agent

# Verify all four pinned harness binaries and the version manifest are present.
RUN set -eu; \
  for bin in /usr/local/bin/claude /usr/local/bin/codex /usr/local/bin/agy /usr/local/bin/opencode; do \
    test -x "${bin}"; \
    test -s "${bin}"; \
  done; \
  test -r /usr/local/share/sandcastle/harness-binaries.json

# Sandcastle bind-mounts the git worktree at /home/agent/workspace and runs commands via exec.
ENTRYPOINT ["sleep", "infinity"]
