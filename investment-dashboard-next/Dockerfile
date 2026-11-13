# Cavka (investment-dashboard-next) — Cloud Run 用イメージ
#
# 2026-11-13: Vercel Hobby の Fluid Active CPU 上限超過で 12/13 まで配信停止 → Cloud Run へ移行。
# Node は 2026-10-21 のセキュリティ修正版 (22.23.4) 以上を使う (docs/SECURITY_NODEJS_2026-10.md)。
# NEXT_PUBLIC_* はビルド時に焼き込まれる: .env.production (gitignore 済み) をビルド前に置くこと。

FROM node:22-alpine AS deps
RUN apk add --no-cache libc6-compat
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:22-alpine AS builder
RUN apk add --no-cache libc6-compat
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=8080 HOSTNAME=0.0.0.0
RUN addgroup -S nodejs && adduser -S nextjs -G nodejs
COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
USER nextjs
EXPOSE 8080
CMD ["node", "server.js"]
