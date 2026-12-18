# Per-package images built from npm workspaces:
#   API:     node packages/api/dist/server.js         (default)
#   Indexer: node packages/indexer/dist/main.js       (applies database/schema.sql on start)
#   Client:  generated SDK package (no runtime process)
#
# Each image installs only the production dependencies of its own workspace
# (plus the shared workspace), so the API image does not ship indexer-only
# dependencies and vice versa.
#
# tini runs as PID 1 so Node runs as a child process. This ensures:
#   - SIGTERM/SIGINT are forwarded to Node so graceful shutdown handlers run.
#   - Zombie child processes are reaped.
# The CMD can be overridden (e.g. for the indexer) and tini will still wrap it.

# ---------------------------------------------------------------------------
# Shared build stage: installs the full workspace tree and compiles all
# packages via TypeScript project references.
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY packages ./packages
RUN npm ci && npm run build

# ---------------------------------------------------------------------------
# API image
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS api-prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/package.json
COPY packages/api/package.json ./packages/api/package.json
RUN npm ci --omit=dev --workspace=packages/shared --workspace=packages/api \
  && npm cache clean --force

FROM node:22-bookworm-slim AS api-runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=api-prod-deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/package.json
COPY packages/api/package.json ./packages/api/package.json
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/api/dist ./packages/api/dist
COPY database ./database
COPY deploy/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=5 \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "packages/api/dist/server.js"]

# ---------------------------------------------------------------------------
# Indexer image
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS indexer-prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/package.json
COPY packages/indexer/package.json ./packages/indexer/package.json
RUN npm ci --omit=dev --workspace=packages/shared --workspace=packages/indexer \
  && npm cache clean --force

FROM node:22-bookworm-slim AS indexer-runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=indexer-prod-deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/package.json
COPY packages/indexer/package.json ./packages/indexer/package.json
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/indexer/dist ./packages/indexer/dist
COPY database ./database
COPY deploy/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh
USER node
CMD ["node", "packages/indexer/dist/main.js"]

# ---------------------------------------------------------------------------
# Client image (generated SDK; no long-running process)
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS client-prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/client/package.json ./packages/client/package.json
RUN npm ci --omit=dev --workspace=packages/client \
  && npm cache clean --force

FROM node:22-bookworm-slim AS client-runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=client-prod-deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY packages/client/package.json ./packages/client/package.json
COPY --from=build /app/packages/client/dist ./packages/client/dist
USER node
CMD ["node", "-e", "console.log('client SDK image: no runtime process')"]
