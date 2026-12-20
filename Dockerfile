FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json LICENSE ./
COPY packages/core/package.json packages/core/
COPY packages/plugin/server/package.json packages/plugin/server/
COPY packages/cli/package.json packages/cli/
COPY site/package.json site/

RUN npm ci --ignore-scripts

COPY packages/core packages/core
COPY packages/plugin/server packages/plugin/server
COPY packages/cli packages/cli

RUN npm run build --workspace @action-hub/core \
  && npm run build --workspace @action-hub/mcp-server \
  && npm run build --workspace @action-hub/cli \
  && npm prune --omit=dev \
  && rm -rf node_modules/@action-hub/site

FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json /app/LICENSE ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/core/package.json ./packages/core/
COPY --from=builder /app/packages/core/dist ./packages/core/dist
COPY --from=builder /app/packages/core/vendor ./packages/core/vendor
COPY --from=builder /app/packages/plugin/server/package.json ./packages/plugin/server/
COPY --from=builder /app/packages/plugin/server/dist ./packages/plugin/server/dist
COPY --from=builder /app/packages/cli/package.json ./packages/cli/
COPY --from=builder /app/packages/cli/dist ./packages/cli/dist

USER node

CMD ["node", "packages/cli/dist/index.js", "start"]
