FROM node:22-bookworm-slim AS builder

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable \
    && corepack prepare pnpm@12.29.0 --activate

COPY . .

RUN pnpm install --frozen-lockfile

RUN DATABASE_URL="postgresql://build:build@localhost:5432/notifications_db?schema=public" \
    pnpm --filter @circleup/notifications db:generate

RUN pnpm exec turbo run build --filter=@circleup/notifications...

RUN pnpm prune --prod --config.confirmModulesPurge=false

FROM node:22-bookworm-slim AS runner

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

ENV NODE_ENV=production

COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/proto ./packages/proto
COPY --from=builder --chown=node:node /app/packages/common/package.json ./packages/common/package.json
COPY --from=builder --chown=node:node /app/packages/common/dist ./packages/common/dist
COPY --from=builder --chown=node:node /app/packages/config/package.json ./packages/config/package.json
COPY --from=builder --chown=node:node /app/packages/config/dist ./packages/config/dist
COPY --from=builder --chown=node:node /app/packages/event-bus/package.json ./packages/event-bus/package.json
COPY --from=builder --chown=node:node /app/packages/event-bus/dist ./packages/event-bus/dist
COPY --from=builder --chown=node:node /app/services/notifications/package.json ./services/notifications/package.json
COPY --from=builder --chown=node:node /app/services/notifications/dist ./services/notifications/dist
COPY --from=builder --chown=node:node /app/services/notifications/generated ./services/notifications/generated
COPY --from=builder --chown=node:node /app/services/notifications/prisma ./services/notifications/prisma

USER node

EXPOSE 50053

CMD ["node", "services/notifications/dist/main.js"]
