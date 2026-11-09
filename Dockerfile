# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS base

# Install OS sandbox tools (util-linux unshare/setpriv/prlimit, bubblewrap, git, curl, ca-certificates, python3)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    bubblewrap \
    util-linux \
    procps \
    python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app/applet

COPY package.json bun.lock* .npmrc ./
COPY artifacts/api-server/package.json ./artifacts/api-server/
COPY artifacts/cosmic-agent/package.json ./artifacts/cosmic-agent/
COPY artifacts/mockup-sandbox/package.json ./artifacts/mockup-sandbox/
COPY lib/api-client-react/package.json ./lib/api-client-react/
COPY lib/api-spec/package.json ./lib/api-spec/
COPY lib/api-zod/package.json ./lib/api-zod/
COPY lib/db/package.json ./lib/db/
COPY scripts/package.json ./scripts/

RUN npm install --legacy-peer-deps

COPY . .

# Provision pinned code-server v4.99.0 with SHA-256 checksum verification & Pix Studio branding
RUN node scripts/provision-pix-studio.mjs && \
    ln -sf /app/applet/.vendor/pix-studio-runtime/bin/code-server /usr/local/bin/pix-studio-server && \
    rm -rf /app/applet/.vendor/cache

# Typecheck and build all frontend + backend workspaces
RUN npm run build

ENV NODE_ENV=production
ENV PORT=3000
ENV COSMIC_WORKSPACE_ROOT=/app/applet/.cosmic-workspaces
ENV COSMIC_DATA_DIR=/app/applet/.cosmic-data

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT}/api/healthz || exit 1

CMD ["node", "artifacts/api-server/dist/index.cjs"]
