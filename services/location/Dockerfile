FROM node:22-bookworm-slim AS builder

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable \
    && corepack prepare pnpm@12.29.0 --activate

COPY . .

RUN pnpm install --frozen-lockfile

RUN DATABASE_URL="postgresql://build:build@localhost:5432/location_db?schema=public" \
    pnpm --filter @circleup/location db:generate

RUN pnpm exec turbo run build --filter=@circleup/location...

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
COPY --from=builder --chown=node:node /app/services/location/package.json ./services/location/package.json
COPY --from=builder --chown=node:node /app/services/location/dist ./services/location/dist
COPY --from=builder --chown=node:node /app/services/location/generated ./services/location/generated
COPY --from=builder --chown=node:node /app/services/location/prisma ./services/location/prisma

USER node

EXPOSE 50054

CMD ["node", "services/location/dist/main.js"]
