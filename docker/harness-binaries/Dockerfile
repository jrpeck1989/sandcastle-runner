# syntax=docker/dockerfile:1

# Minimal, multi-arch (linux/amd64, linux/arm64) harness-binaries artifact image.
# Ships only checksum-verified, pinned CLI binaries (claude, codex, agy, opencode)
# and the machine-readable version/checksum manifest in /usr/local/.
#
# Polyglot projects adopt all pinned harnesses in a single Dockerfile line:
#   COPY --from=ghcr.io/<owner>/sandcastle-runner-harness-binaries:<tag>@sha256:<digest> /usr/local/ /usr/local/
#
# Build from the repository root so src/data/harness-binaries.json is in context:
#   docker buildx build -f docker/harness-binaries/Dockerfile --platform linux/amd64,linux/arm64 .
ARG TARGETARCH

# --- Claude Code 2.1.345 (native binary) ---
FROM scratch AS claude-amd64
ADD --checksum=sha256:ae700e8ead0ca546017716bb07d708b13647de63e0cb9218eed14f3ec59139d6 --chmod=0755 \
  https://downloads.claude.ai/claude-code-releases/2.1.345/linux-x64/claude /claude

FROM scratch AS claude-arm64
ADD --checksum=sha256:15c947b38f057fae24a172a02f236e5d08dab8377f2c7b152c41905f59975ac1 --chmod=0755 \
  https://downloads.claude.ai/claude-code-releases/2.1.345/linux-arm64/claude /claude

FROM claude-${TARGETARCH} AS claude

# --- Codex 0.178.0 (musl tarball) ---
FROM scratch AS codex-amd64
ADD --checksum=sha256:0509630fd2a65c6dd96b3bb6fdd7e3922c78899b324be86748f6fc3535b8705f \
  https://github.com/openai/codex/releases/download/rust-v0.178.0/codex-x86_64-unknown-linux-musl.tar.gz /codex.tar.gz

FROM scratch AS codex-arm64
ADD --checksum=sha256:bb12c2b70cfbdddf9a3026799980a02657e91bf295a94a1490b54f760b869dea \
  https://github.com/openai/codex/releases/download/rust-v0.178.0/codex-aarch64-unknown-linux-musl.tar.gz /codex.tar.gz

FROM codex-${TARGETARCH} AS codex

# --- Antigravity CLI (agy) 1.6.0 (tarball; verified by both SHA-256 and upstream SHA-512) ---
FROM scratch AS agy-amd64
ADD --checksum=sha256:fa87f972d284c69cc2dad2ed3f080c7a3ef2293ab49798ac6f338acd7db8b4c6 \
  https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.0-6289397793030144/linux-x64/cli_linux_x64.tar.gz /agy.tar.gz

FROM scratch AS agy-arm64
ADD --checksum=sha256:b638ca47e4d6accf481455061cd8108daea8b89ac92f76594aa06ded6a3b4ae8 \
  https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.0-6289397793030144/linux-arm/cli_linux_arm64.tar.gz /agy.tar.gz

FROM agy-${TARGETARCH} AS agy

# --- OpenCode 2.6.3 (tarball) ---
FROM scratch AS opencode-amd64
ADD --checksum=sha256:26959fd66d96c5d9241d308725a98abfdece1937174198f5a400418b2f4a7d30 \
  https://github.com/anomalyco/opencode/releases/download/v2.6.3/opencode-linux-x64.tar.gz /opencode.tar.gz

FROM scratch AS opencode-arm64
ADD --checksum=sha256:f540910c70ee7c5e2cc866c2bf7c2877a1f53bdf40e2b110ec0fdc8c643915b0 \
  https://github.com/anomalyco/opencode/releases/download/v2.6.3/opencode-linux-arm64.tar.gz /opencode.tar.gz

FROM opencode-${TARGETARCH} AS opencode

# --- Assemble binaries and version manifest on the native build platform ---
FROM --platform=$BUILDPLATFORM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS assemble
ARG TARGETARCH

COPY --from=claude /claude /staging/claude
COPY --from=codex /codex.tar.gz /staging/codex.tar.gz
COPY --from=agy /agy.tar.gz /staging/agy.tar.gz
COPY --from=opencode /opencode.tar.gz /staging/opencode.tar.gz
COPY src/data/harness-binaries.json /out/usr/local/share/sandcastle/harness-binaries.json

RUN set -eu; \
  mkdir -p /out/usr/local/bin /out/usr/local/share/sandcastle; \
  case "${TARGETARCH}" in \
    amd64) \
      codex_entry="codex-x86_64-unknown-linux-musl"; \
      agy_sha512="213ec4765c6d34a570a65755ab67ffb3f64888be7481e2359873aaaa828a99bda23e8b982375a560d05026b52fa12a4750e791b129b78659a35a4fc0669ca843"; \
      ;; \
    arm64) \
      codex_entry="codex-aarch64-unknown-linux-musl"; \
      agy_sha512="ca6f71b519e4d00c010dc15895c49eddf51cd7701cd2a8c2629b2fa29d5e5f383600988d18f240531cf4318561315e2f133e51cb92d6e7b28043a152de8a4564"; \
      ;; \
    *) \
      echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; \
      exit 1; \
      ;; \
  esac; \
  printf '%s  %s\n' "${agy_sha512}" "/staging/agy.tar.gz" | sha512sum --check --strict; \
  install -m 0755 /staging/claude /out/usr/local/bin/claude; \
  tar -xzf /staging/codex.tar.gz -C /staging "${codex_entry}"; \
  install -m 0755 "/staging/${codex_entry}" /out/usr/local/bin/codex; \
  tar -xzf /staging/agy.tar.gz -C /staging antigravity; \
  install -m 0755 /staging/antigravity /out/usr/local/bin/agy; \
  tar -xzf /staging/opencode.tar.gz -C /staging opencode; \
  install -m 0755 /staging/opencode /out/usr/local/bin/opencode; \
  chmod 0644 /out/usr/local/share/sandcastle/harness-binaries.json; \
  for bin in /out/usr/local/bin/claude /out/usr/local/bin/codex /out/usr/local/bin/agy /out/usr/local/bin/opencode; do \
    test -x "${bin}"; \
    test -s "${bin}"; \
    test "$(od -An -tx1 -N4 "${bin}" | tr -d ' \n')" = "7f454c46"; \
  done; \
  test -r /out/usr/local/share/sandcastle/harness-binaries.json

# --- Minimal scratch artifact image ---
FROM scratch
LABEL org.opencontainers.image.title="sandcastle-runner-harness-binaries" \
      org.opencontainers.image.description="Checksum-verified, pinned coding harness CLIs (claude, codex, agy, opencode) and manifest for composable COPY --from adoption." \
      org.opencontainers.image.licenses="Apache-2.0"

COPY --from=assemble /out/usr/local/ /usr/local/
