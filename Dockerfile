# syntax=docker/dockerfile:1
# ==============================================================================
# SAP Integration Suite MCP Server — container image
#
# - Base image pinned by digest (node:24-alpine, multi-arch index); Dependabot
#   updates the digest. Alpine security updates are applied while building,
#   because a pinned base can lag behind them.
# - Production dependencies installed with `npm ci --omit=dev` in the final stage.
# - Runs as the unprivileged `node` user under tini; compatible with a read-only
#   root filesystem (`--read-only --tmpfs /tmp`).
# - Binds 0.0.0.0 inside the container; HTTP transports still refuse to start
#   without inbound authentication unless MCP_ALLOW_UNAUTHENTICATED=true.
# ==============================================================================
ARG NODE_IMAGE=node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c

# ------------------------------------------------------------------------------
# 1. Build stage
# ------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ------------------------------------------------------------------------------
# 2. Runtime stage
# ------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="sap-integration-suite-mcp-server" \
      org.opencontainers.image.description="Model Context Protocol server for the SAP Integration Suite" \
      org.opencontainers.image.source="https://github.com/ridvanpolat/sap-integration-suite-mcp-server" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"

RUN apk upgrade --no-cache && apk add --no-cache tini

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    NPM_CONFIG_UPDATE_NOTIFIER=false

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist

USER node
EXPOSE 3000

# Liveness of the HTTP transports. For STDIO use (`node dist/index.js`) run with --no-healthcheck.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/livez').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["/sbin/tini", "--"]
# Default: Streamable HTTP. Other transports:
#   docker run -i --rm --env-file .env <image> node dist/index.js        (STDIO)
#   docker run -p 3000:3000 --env-file .env <image> node dist/sse.js    (SSE, deprecated)
CMD ["node", "dist/streamable-http.js"]
