# syntax=docker/dockerfile:1

# ============================================================
# 阶段 1：安装依赖
# ============================================================
FROM node:20-alpine AS deps
WORKDIR /app

# 利用 layer 缓存：仅当 package.json / lockfile 变更时才重新 npm ci
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

# ============================================================
# 阶段 2：构建
# ============================================================
FROM node:20-alpine AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
# 开启 standalone 输出（本地开发/构建不受影响）
ENV NEXT_OUTPUT=standalone

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# 生产构建（NEXT_OUTPUT=standalone 时输出精简 standalone 产物）
RUN npm run build

# ============================================================
# 阶段 3：精简运行镜像
# ============================================================
# 运行阶段用 Debian（glibc）而非 Alpine：Antigravity 接入需要在容器内执行官方 `agy`
# 二进制（glibc 动态链接的 Go 程序），musl 镜像无法直接运行。构建阶段仍用 Alpine，
# 产物是平台无关的 JS，不受影响。
FROM node:20-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=5173
ENV HOSTNAME=0.0.0.0

# agy 是 Go 程序，TLS 校验依赖系统根证书；slim 镜像默认不带 ca-certificates，
# 缺失时容器内执行会报 x509: certificate signed by unknown authority
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# 直接使用基础镜像自带的 node 用户（uid=1000），匹配 Linux 默认首用户
# standalone 运行产物（含 server.js 与所需 node_modules）
COPY --from=builder --chown=node:node /app/.next/standalone ./
# 静态资源（standalone 产物不包含 .next/static，需手动复制）
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
# 公开静态资源（如 public/ 目录存在则复制；当前项目未使用）
# COPY --from=builder --chown=node:node /app/public ./public

# 数据目录：store.json 在此生成，通过 volume 挂载实现持久化
RUN mkdir -p /app/data && chown node:node /app/data

USER node
EXPOSE 5173

# 数据卷（docker compose 中挂载宿主 ./data 覆盖）
VOLUME ["/app/data"]

CMD ["node", "server.js"]
