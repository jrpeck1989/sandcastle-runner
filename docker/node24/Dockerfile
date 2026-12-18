# syntax=docker/dockerfile:1

# Thin Node 24 convenience image layered cleanly on top of harness-binaries.
# Reuses pinned, checksum-verified harness CLIs without re-downloading them.
ARG HARNESS_BINARIES_IMAGE=sandcastle-runner-harness-binaries:local
FROM ${HARNESS_BINARIES_IMAGE} AS harness-binaries

FROM node:25-bookworm-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370

LABEL org.opencontainers.image.title="sandcastle-runner-node24" \
      org.opencontainers.image.description="Node 24 convenience sandbox image layered on sandcastle-runner harness-binaries." \
      org.opencontainers.image.licenses="Apache-2.0"

# Install system dependencies. ca-certificates must be >= 20250419~deb12u2 to
# block compromised eMudhra intermediates.
RUN set -eu; \
  apt-get update; \
  apt-get install -y --no-install-recommends ca-certificates git; \
  update-ca-certificates; \
  dpkg --compare-versions "$(dpkg-query -W -f='${Version}' ca-certificates)" ge "20250419~deb12u2"; \
  rm -rf /var/lib/apt/lists/*

# Compose all pinned harness binaries and version manifest in one line.
COPY --from=harness-binaries /usr/local/ /usr/local/

# Keep pinned harness CLIs deterministic and quiet in unattended sandboxes.
ENV HOME=/home/agent \
    DISABLE_UPDATES=1 \
    DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1 \
    OPENCODE_DISABLE_AUTOUPDATE=1 \
    AGY_CLI_DISABLE_AUTO_UPDATE=true

# Align non-root UID/GID for both rootless Podman (default 1000:1000 keep-id)
# and GitHub-hosted Ubuntu runners (override AGENT_UID/AGENT_GID at build time).
ARG AGENT_UID=1000
ARG AGENT_GID=1000
RUN set -eu; \
  groupmod -o -g "${AGENT_GID}" node; \
  usermod -o -u "${AGENT_UID}" -g "${AGENT_GID}" -d /home/agent -m -l agent node; \
  mkdir -p /home/agent/workspace /home/agent/.local/bin; \
  chown -R "${AGENT_UID}:${AGENT_GID}" /home/agent; \
  chmod 0775 /home/agent /home/agent/workspace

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
