# syntax=docker/dockerfile:1.7
ARG NODE_IMAGE=node:22-alpine
ARG ALPINE_MIRROR=dl-cdn.alpinelinux.org
ARG DEBIAN_MIRROR=deb.debian.org
ARG NPM_REGISTRY=http://172.17.0.1:4873
ARG APP_VERSION=unknown

FROM ${NODE_IMAGE} AS base
ARG ALPINE_MIRROR
WORKDIR /app

# Use the official Alpine mirror by default. A repository variable/build arg can
# override it for environments that require a regional mirror.
RUN if [ "$ALPINE_MIRROR" != "dl-cdn.alpinelinux.org" ]; then \
      sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_MIRROR}|g" /etc/apk/repositories; \
    fi

FROM base AS builder
ARG ALPINE_MIRROR
ARG DEBIAN_MIRROR
ARG NPM_REGISTRY
# Opt-in: NEXT_SKIP_BUILD_CHECKS=1 -> next build пропускает type-check и lint.
ARG NEXT_SKIP_BUILD_CHECKS=0

RUN --mount=type=cache,target=/var/cache/apt \
    if command -v apk >/dev/null; then \
      apk add --no-cache python3 make g++ linux-headers; \
    else \
      if [ "$DEBIAN_MIRROR" != "deb.debian.org" ]; then \
        sed -i "s|deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list 2>/dev/null || true; \
      fi; \
      apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*; \
    fi

COPY package.json package-lock.json ./
# Build-контейнер достаёт verdaccio через gateway docker0 (172.17.0.1) —
# deploy/init.sh поднимает TCP-форвардер, если verdaccio слушает только
# loopback. --network=host в RUN не используем: его запрещает docker-driver
# buildx, а docker-container driver требует отдельный buildkit-образ.
RUN --mount=type=cache,target=/root/.npm \
    npm ci \
      --registry="${NPM_REGISTRY}" \
      --fetch-retries=5 \
      --fetch-retry-factor=2 \
      --fetch-retry-mintimeout=10000 \
      --fetch-retry-maxtimeout=120000 \
      --fetch-timeout=300000 \
 && npm install --no-save --registry="${NPM_REGISTRY}" ws

COPY . ./
ENV NEXT_TELEMETRY_DISABLED=1 \
    NEXT_SKIP_BUILD_CHECKS=${NEXT_SKIP_BUILD_CHECKS}
RUN npm run build

# godot-mcp: upstream publishes no releases (no tags, no binaries), so the MCP
# server is built from a pinned commit instead of being downloaded. CGO is off,
# making the result a static binary that runs on both alpine and glibc runners;
# the build stage itself is discarded. Bump GODOT_MCP_COMMIT deliberately —
# the MCP shape the agents receive changes with it. GODOT_MCP_ENABLED=0 keeps
# image builds working where GitHub or the Go module proxy is unreachable; the
# dashboard toggle then simply finds no binary and sessions stay unaffected.
FROM golang:1.27-alpine AS godot-mcp
ARG ALPINE_MIRROR
ARG GODOT_MCP_ENABLED=1
ARG GODOT_MCP_COMMIT=ff65bf18f128dbf471336b9710b9ddfe468ca7ce
# Deployments behind a mirror can point this at goproxy.cn or an internal proxy.
ARG GOPROXY=https://proxy.golang.org,direct
RUN if [ "${GODOT_MCP_ENABLED}" = "0" ]; then \
      echo "godot-mcp: disabled (GODOT_MCP_ENABLED=0)"; exit 0; \
    fi; \
    if [ "$ALPINE_MIRROR" != "dl-cdn.alpinelinux.org" ]; then \
      sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_MIRROR}|g" /etc/apk/repositories; \
    fi && apk add --no-cache git ca-certificates
WORKDIR /src
ENV CGO_ENABLED=0 \
    GOPROXY=${GOPROXY}
# Fetching the exact commit keeps the image reproducible even if main moves;
# --depth 1 avoids cloning the whole history for a single build. The enabled
# check is repeated here because every RUN is a separate shell.
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    if [ "${GODOT_MCP_ENABLED}" = "0" ]; then \
      mkdir -p /out && echo "godot-mcp: skipped"; exit 0; \
    fi; \
    git init -q && \
    git remote add origin https://github.com/OREBRON/godot-mcp && \
    git fetch -q --depth 1 origin "${GODOT_MCP_COMMIT}" && \
    git checkout -q FETCH_HEAD && \
    test "$(git rev-parse HEAD)" = "${GODOT_MCP_COMMIT}" && \
    go build -trimpath -ldflags="-s -w" -o /out/godot-mcp ./cmd/godot-mcp

FROM ${NODE_IMAGE} AS runner
ARG ALPINE_MIRROR
ARG DEBIAN_MIRROR
ARG APP_VERSION
ARG NPM_REGISTRY=http://172.17.0.1:4873
WORKDIR /app

RUN if command -v apk >/dev/null; then \
      if [ "$ALPINE_MIRROR" != "dl-cdn.alpinelinux.org" ]; then \
        sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_MIRROR}|g" /etc/apk/repositories; \
      fi; \
    elif [ "$DEBIAN_MIRROR" != "deb.debian.org" ]; then \
      sed -i "s|deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list 2>/dev/null || true; \
    fi

LABEL org.opencontainers.image.title="acp-agenter" \
      org.opencontainers.image.version="${APP_VERSION}"

ENV NODE_ENV=production
ENV PORT=20128
ENV HOSTNAME=0.0.0.0
ENV NEXT_TELEMETRY_DISABLED=1
ENV DATA_DIR=/app/data

# All system-level installs stay BEFORE the app COPYs below: they don't
# depend on build output, so BuildKit caches them across code changes and
# they stop re-downloading apt/npm payloads on every build.
RUN cat > /entrypoint.sh <<'EOF'
#!/bin/sh
chown -R node:node /app/data /app/data-home 2>/dev/null
# Codex >=0.115 defaults to a bubblewrap+seccomp sandbox that cannot run inside
# this container (no userns/mount caps, bind-mounted workspaces — upstream
# recommends danger-full-access when the container is the boundary). The ACP
# permission layer still gates every tool call, so the inner sandbox is the
# second line we deliberately drop. Written at container start because
# ~/.codex is a runtime bind mount, not image content. Override per-deploy
# with CODEX_SANDBOX_MODE=workspace-write etc. Every ACP session additionally
# carries the override via CODEX_CONFIG (see executors/codex-acp.js), so a
# later rewrite of config.toml cannot bring bwrap back.
mkdir -p /home/node/.codex 2>/dev/null
node /usr/local/lib/acp-agenter/ensure-codex-sandbox.mjs || true
chown node:node /home/node/.codex /home/node/.codex/config.toml 2>/dev/null || true
# Docker may have created ~/.cache as root when wiring the bind mounts below.
# devin downloads tools into ~/.cache/devin, so a root-owned parent means
# "Permission denied (os error 13)" on every launch. Non-recursive on purpose:
# the mounted subdirectories keep their own ownership.
mkdir -p /home/node/.cache 2>/dev/null
chown node:node /home/node/.cache 2>/dev/null || true
# Legacy path used by document-reading snippets; the real package lives in
# /opt/acp-pdf and is on PYTHONPATH, so this is only a compatibility alias.
ln -sfn /opt/acp-pdf /tmp/resume-pdf-reader 2>/dev/null || true
EOF
RUN if command -v apk >/dev/null; then \
      apk add --no-cache su-exec ca-certificates python3 py3-pip git ripgrep; \
      printf 'exec su-exec node "$@"\n' >> /entrypoint.sh; \
    else \
      apt-get update && apt-get install -y --no-install-recommends gosu ca-certificates python3 python3-pip python3-venv git bubblewrap ripgrep php-cli php-mbstring php-xml php-curl php-zip php-mysql php-pgsql php-sqlite3 php-bcmath php-intl php-gd composer unzip && rm -rf /var/lib/apt/lists/*; \
      printf 'exec gosu node "$@"\n' >> /entrypoint.sh; \
    fi && chmod +x /entrypoint.sh

# PDF parser for agent tool-use (resume/CV and document workflows). Installed
# into the image rather than /tmp: restarts must not wipe it, and agents must
# not need network access at session start. PYTHONPATH makes `import pypdf`
# work for every agent; the /tmp/resume-pdf-reader symlink below is for scripts
# that hardcode that path.
ARG PYPDF_VERSION=7.3.1
RUN python3 -m pip install --no-cache-dir --no-user --target /opt/acp-pdf "pypdf==${PYPDF_VERSION}" && \
    chmod -R a+rX /opt/acp-pdf
ENV PYTHONPATH=/opt/acp-pdf

# Global CLI analyzers for agent tool-use: vue-tsc/tsc (types), eslint, prettier.
# A dedicated prefix keeps npm -g off the read-only nvm mount from the host;
# symlinks into /usr/local/bin keep them on PATH regardless of NPM_CONFIG_PREFIX
# at runtime (compose points it at /app/data/npm-global so agent-run installs
# land in the volume and survive rebuilds).
ENV NPM_CONFIG_PREFIX=/opt/npm-global
RUN --mount=type=cache,target=/root/.npm \
    npm install -g --registry="${NPM_REGISTRY}" typescript @vue/language-server eslint prettier vue-tsc && \
    ln -s /opt/npm-global/bin/* /usr/local/bin/

# sqlang CLI: pinned release, sha256-verified. Prebuilt binaries are
# glibc-only — musl/alpine and exotic arches skip this step, and agents then
# simply don't get the sqlang MCP (sqlangMcpTarget resolves lazily).
ARG SQLANG_VERSION=v0.2.0
ARG SQLANG_SHA256_X86_64=b41cad272355439f33f2bb18a44a09da80d6157cc340b236026a3f23f7fb1324
ARG SQLANG_SHA256_AARCH64=122804a55154d5f635f4adc0ae089517d1db41e4a59b57159151a7d363ff9b09
RUN set -eu; \
    if command -v apk >/dev/null 2>&1; then \
      echo "sqlang: no musl prebuilt, skipped"; exit 0; \
    fi; \
    arch="$(uname -m)"; \
    case "$arch" in \
      x86_64) sum="$SQLANG_SHA256_X86_64";; \
      aarch64|arm64) arch="aarch64"; sum="$SQLANG_SHA256_AARCH64";; \
      *) echo "sqlang: unsupported arch $arch, skipped"; exit 0;; \
    esac; \
    node -e 'fetch(process.argv[1]).then(r=>{if(!r.ok)throw new Error("HTTP "+r.status);return r.arrayBuffer()}).then(b=>require("fs").writeFileSync("/tmp/sqlang.tar.gz",Buffer.from(b)))' \
      "https://github.com/vitalics/sqlang/releases/download/${SQLANG_VERSION}/sqlang-${SQLANG_VERSION}-${arch}-unknown-linux-gnu.tar.gz"; \
    echo "${sum}  /tmp/sqlang.tar.gz" | sha256sum -c -; \
    mkdir -p /tmp/sqlang && tar -xzf /tmp/sqlang.tar.gz -C /tmp/sqlang; \
    bin="$(find /tmp/sqlang -type f -name sqlang | head -1)"; \
    [ -n "$bin" ] || { echo "sqlang: binary missing from tarball" >&2; exit 1; }; \
    install -m 755 "$bin" /usr/local/bin/sqlang; \
    rm -rf /tmp/sqlang /tmp/sqlang.tar.gz

# Godot MCP server built in the stage above (the directory is empty when
# GODOT_MCP_ENABLED=0). On PATH, so godotMcpTarget() resolves it with no
# host-side install; the dashboard toggle still applies. The Godot project
# itself needs addons/godot_mcp for the scene/node tools (project/game/
# script_check work without it).
COPY --from=godot-mcp /out /tmp/godot-mcp-out
RUN if [ -x /tmp/godot-mcp-out/godot-mcp ]; then \
      install -m 755 /tmp/godot-mcp-out/godot-mcp /usr/local/bin/godot-mcp; \
    else \
      echo "godot-mcp: not built, Godot MCP stays disabled"; \
    fi && rm -rf /tmp/godot-mcp-out

COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/custom-server.js ./custom-server.js
COPY --from=builder /app/open-sse ./open-sse
COPY --from=builder /app/skills ./skills
# Optional host-command runner: the in-container MCP plugin writes queue files;
# the host daemon (outside the image) performs whitelisted commands.
COPY --from=builder /app/host-runner ./host-runner
# Next file tracing can omit sibling files; MITM runs server.js as a separate process.
COPY --from=builder /app/src/mitm ./src/mitm
# ACP WebSocket bridge and custom-server import src/lib (DB repos, agent
# settings) and src/sse/services (auth) at runtime; tracing omits them.
COPY --from=builder /app/src/lib ./src/lib
# Entrypoint helper: keeps Codex's sandbox_mode in the root TOML table.
COPY --from=builder /app/scripts/ensure-codex-sandbox.mjs /usr/local/lib/acp-agenter/ensure-codex-sandbox.mjs
COPY --from=builder /app/src/sse ./src/sse
COPY --from=builder /app/src/shared ./src/shared
COPY --from=builder /app/src/models ./src/models
# Runtime ESM loader that resolves the "@/..." path aliases used by src/lib
# outside the Next bundle (custom-server.js runs as plain Node).
COPY --from=builder /app/alias-loader.mjs ./alias-loader.mjs
# Standalone node_modules may omit deps only required by the MITM child process.
COPY --from=builder /app/node_modules/node-forge ./node_modules/node-forge
# Ensure `next` is available at runtime in case tracing did not include it.
COPY --from=builder /app/node_modules/next ./node_modules/next
# sql.js loads dist/sql-wasm.wasm by path at runtime; tracing only follows JS imports,
# so the last-resort DB driver would abort with ENOENT on the missing binary.
COPY --from=builder /app/node_modules/sql.js ./node_modules/sql.js
# node-machine-id is createRequire-loaded at runtime; tracing omits it.
COPY --from=builder /app/node_modules/node-machine-id ./node_modules/node-machine-id
# src/lib/db repos are imported raw (not bundled) and need their deps present.
COPY --from=builder /app/node_modules/uuid ./node_modules/uuid
COPY --from=builder /app/node_modules/undici ./node_modules/undici
# The ACP WebSocket bridge imports `ws` at runtime; standalone tracing omits it.
COPY --from=builder /app/node_modules/ws ./node_modules/ws

RUN mkdir -p /app/data && chown -R node:node /app && \
  mkdir -p /app/data-home && chown node:node /app/data-home && \
  # Docker auto-creates missing bind-mount parents as root-owned; opencode
  # needs its state dirs writable (log, db) by the node user at first launch.
  mkdir -p /home/node/.local/share/opencode /home/node/.local/state/opencode /home/node/.config/opencode && chown -R node:node /home/node && \
  ln -sf /app/data-home /root/.acp-agenter 2>/dev/null || true

EXPOSE 20128

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "custom-server.js"]
