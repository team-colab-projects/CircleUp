FROM node:22-bookworm-slim AS builder

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable \
    && corepack prepare pnpm@12.29.0 --activate

COPY . .

RUN pnpm install --frozen-lockfile

RUN DATABASE_URL="postgresql://build:build@localhost:5432/media_db?schema=public" \
    pnpm --filter @circleup/media db:generate

RUN pnpm exec turbo run build --filter=@circleup/media...

RUN pnpm prune --prod --config.confirmModulesPurge=false

FROM node:22-bookworm-slim AS runner

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates openssl python3 python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/proto ./packages/proto
COPY --from=builder --chown=node:node /app/services/media/package.json ./services/media/package.json
COPY --from=builder --chown=node:node /app/services/media/dist ./services/media/dist
COPY --from=builder --chown=node:node /app/services/media/generated ./services/media/generated
COPY --from=builder --chown=node:node /app/services/media/prisma ./services/media/prisma
COPY --from=builder --chown=node:node /app/services/media/worker ./services/media/worker

RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir -r /app/services/media/worker/requirements.txt

ENV NODE_ENV=production
ENV MEDIA_PYTHON=/opt/venv/bin/python

USER node

EXPOSE 50057

CMD ["node", "services/media/dist/main.js"]
