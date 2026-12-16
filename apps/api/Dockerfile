# DevScope API Dockerfile
FROM node:20-alpine AS base
RUN corepack enable && corepack prepare pnpm@latest --activate

# 构建阶段
FROM base AS builder
WORKDIR /app

COPY package.json pnpm-workspace.yaml turbo.json pnpm-lock.yaml ./
COPY apps/api/package.json ./apps/api/
COPY apps/mcp/package.json ./apps/mcp/
COPY packages/ai/package.json ./packages/ai/
COPY packages/client/package.json ./packages/client/
COPY packages/db/package.json ./packages/db/
COPY packages/shared/package.json ./packages/shared/

RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm -r --filter @devscope/api... build

# 运行阶段 - 直接用 builder 的 node_modules
FROM base AS runner
WORKDIR /app

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 devscope
RUN mkdir -p /app/reports && chown devscope:nodejs /app/reports

COPY --from=builder /app/apps/api ./apps/api
COPY --from=builder /app/apps/mcp ./apps/mcp
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=builder /app/pnpm-lock.yaml ./pnpm-lock.yaml

ENV NODE_ENV=production
ENV PORT=3001

USER devscope
EXPOSE 3001
CMD ["node", "apps/api/dist/index.js"]
