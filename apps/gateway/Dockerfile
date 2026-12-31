FROM node:22-bookworm-slim AS builder

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable \
    && corepack prepare pnpm@12.29.0 --activate

COPY . .

RUN pnpm install --frozen-lockfile

RUN pnpm exec turbo run build --filter=@circleup/gateway...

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
COPY --from=builder --chown=node:node /app/packages/generated/package.json ./packages/generated/package.json
COPY --from=builder --chown=node:node /app/packages/generated/dist ./packages/generated/dist
COPY --from=builder --chown=node:node /app/apps/gateway/package.json ./apps/gateway/package.json
COPY --from=builder --chown=node:node /app/apps/gateway/dist ./apps/gateway/dist

USER node

EXPOSE 3000 50050

CMD ["node", "apps/gateway/dist/main.js"]
