# syntax=docker/dockerfile:1.7
#
# One build for all three services; pick the image with --target:
#   docker build --target api    -t rolloutlab-api .
#   docker build --target worker -t rolloutlab-worker .
#   docker build --target web    -t rolloutlab-web .
# `compose.yaml` does this under the `app` profile (`pnpm app:up`).

ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS base
ENV npm_config_store_dir=/pnpm/store \
    NEXT_TELEMETRY_DISABLED=1
# pnpm from npm rather than corepack: older corepack releases fail on npm's
# rotated registry signing keys. Keep the version in step with "packageManager".
RUN npm install -g pnpm@9.12.0 && npm cache clean --force
WORKDIR /repo

# ---------------------------------------------------------------------------
# Build: install the workspace, compile every package and app, then copy each
# Node service with only its production dependencies into /out/<service>.
FROM base AS build
COPY . .
# No lockfile is committed yet, so dependencies resolve from package.json ranges.
RUN --mount=type=cache,id=rolloutlab-pnpm,target=/pnpm/store \
    pnpm install --no-frozen-lockfile
RUN pnpm build:packages \
 && pnpm --filter @rolloutlab/api --filter @rolloutlab/worker build \
 && ROLLOUTLAB_WEB_STANDALONE=1 pnpm --filter @rolloutlab/web build
RUN --mount=type=cache,id=rolloutlab-pnpm,target=/pnpm/store \
    pnpm --filter @rolloutlab/api deploy --prod /out/api \
 && pnpm --filter @rolloutlab/worker deploy --prod /out/worker

# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
USER node

# API: in-memory store seeded with the synthetic demo workspaces on start.
FROM runtime AS api
COPY --from=build --chown=root:root /out/api /app
ENV API_PORT=4000
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.API_PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/server.js"]

# Metrics worker: polls the API (ROLLOUTLAB_API_URL); no port of its own.
FROM runtime AS worker
COPY --from=build --chown=root:root /out/worker /app
CMD ["node", "dist/index.js"]

# Storefront + release dashboard: Next.js standalone server. It changes into
# apps/web on start, so the default flag snapshot is apps/web/flags/development.json.
FROM runtime AS web
COPY --from=build --chown=root:root /repo/apps/web/.next/standalone /app
COPY --from=build --chown=root:root /repo/apps/web/.next/static /app/apps/web/.next/static
COPY --from=build --chown=root:root /repo/apps/web/flags /app/apps/web/flags
ENV PORT=3000 \
    HOSTNAME=0.0.0.0
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/web/server.js"]
