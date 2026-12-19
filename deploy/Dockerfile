# syntax=docker/dockerfile:1
# Take 5 production images. Build from the repository root:
#   docker build -f deploy/Dockerfile --target api .
#   docker build -f deploy/Dockerfile --target web .

FROM node:20-alpine AS build
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/domain/package.json packages/domain/
COPY packages/qr-protocol/package.json packages/qr-protocol/
COPY packages/web-common/package.json packages/web-common/
COPY apps/api/package.json apps/api/
COPY apps/web-driver/package.json apps/web-driver/
COPY apps/web-scanner/package.json apps/web-scanner/
COPY apps/web-admin/package.json apps/web-admin/
COPY tests/e2e/package.json tests/e2e/
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter '!@tf/e2e'
COPY . .
RUN pnpm --filter @tf/domain --filter @tf/qr-protocol build \
 && pnpm --filter @tf/api build \
 && pnpm --filter @tf/web-driver --filter @tf/web-scanner --filter @tf/web-admin exec vite build
# Standalone API folder with production dependencies only (workspace packages copied in).
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm --filter @tf/api deploy --prod /out/api

FROM node:20-alpine AS api
ENV NODE_ENV=production
WORKDIR /app
# Security updates of the base system; npm and corepack are not needed to run the API, and they carry most of the
# known vulnerabilities of the Node image, so they are removed (the CI image scan blocks on critical ones).
RUN apk upgrade --no-cache && apk add --no-cache tini su-exec \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && addgroup -S tf && adduser -S tf -G tf && mkdir -p /data/storage && chown tf:tf /data/storage
COPY --from=build --chown=tf:tf /out/api/node_modules ./node_modules
COPY --from=build --chown=tf:tf /out/api/package.json ./package.json
COPY --from=build --chown=tf:tf /src/apps/api/dist ./dist
COPY --from=build --chown=tf:tf /src/apps/api/migrations ./migrations
# Runs as root only long enough to give the photo volume to tf, then as tf (deploy/api-entrypoint.sh).
COPY --chmod=755 deploy/api-entrypoint.sh /usr/local/bin/api-entrypoint.sh
ENV STORAGE_DIR=/data/storage PORT=4000
EXPOSE 4000
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/api-entrypoint.sh"]
CMD ["node", "dist/server.js"]

FROM caddy:2-alpine AS web
RUN apk upgrade --no-cache
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /src/apps/web-driver/dist /srv/driver
COPY --from=build /src/apps/web-scanner/dist /srv/cashier
COPY --from=build /src/apps/web-admin/dist /srv/admin
