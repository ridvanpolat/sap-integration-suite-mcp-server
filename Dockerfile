# syntax=docker/dockerfile:1
# ==============================================================================
# SAP Integration Suite MCP Server — container image
#
# - Base image pinned by digest (node:24-alpine, multi-arch index); Dependabot
#   updates the digest in every FROM line. Alpine security updates are applied
#   while building, because a pinned base can lag behind them.
# - The runtime image contains Node.js, the compiled server and its production
#   dependencies. npm, npx, Corepack and Yarn are removed: the server never runs
#   them, and the copies bundled with the base image carry their own advisories.
#   The final stage is copied from a prepared root filesystem into an empty
#   image, so the removed files are in no layer.
# - Published for linux/amd64 and linux/arm64. The build and dependency stages
#   run on the platform of the build machine: their output is JavaScript, and no
#   production dependency has native code or install scripts (checked by
#   tests/regression/container-image.test.ts). Only the root filesystem stage
#   runs for the target platform.
# - Runs as the unprivileged `node` user under tini; compatible with a read-only
#   root filesystem (`--read-only --tmpfs /tmp`).
# - Binds 0.0.0.0 inside the container; the HTTP transport still refuses to start
#   without inbound authentication unless MCP_ALLOW_UNAUTHENTICATED=true.
# ==============================================================================
# ------------------------------------------------------------------------------
# 1. Build stage: compile TypeScript
# ------------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ------------------------------------------------------------------------------
# 2. Dependency stage: production dependencies only
# ------------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# ------------------------------------------------------------------------------
# 3. Root filesystem: patched base without package managers, plus the application
# ------------------------------------------------------------------------------
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS rootfs
RUN apk upgrade --no-cache && apk add --no-cache tini \
 && rm -rf /usr/local/lib/node_modules \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*
WORKDIR /app
COPY --from=deps /app/package.json /app/package-lock.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

# ------------------------------------------------------------------------------
# 4. Runtime image: an empty image that receives the prepared root filesystem
# ------------------------------------------------------------------------------
FROM scratch AS runtime
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="sap-integration-suite-mcp-server" \
      org.opencontainers.image.description="Model Context Protocol server for the SAP Integration Suite" \
      org.opencontainers.image.source="https://github.com/ridvanpolat/sap-integration-suite-mcp-server" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"

COPY --from=rootfs / /

# An image built from scratch inherits no environment, so PATH is set here.
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

WORKDIR /app
USER node
EXPOSE 3000

# Liveness of the HTTP transport. For STDIO use (`node dist/index.js`) run with --no-healthcheck.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/livez').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["/sbin/tini", "--"]
# Default: Streamable HTTP. For STDIO:
#   docker run -i --rm --env-file .env <image> node dist/index.js        (STDIO)
CMD ["node", "dist/streamable-http.js"]
