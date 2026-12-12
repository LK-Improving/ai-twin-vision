# ---------- build stage ----------
FROM node:22-alpine AS builder
WORKDIR /workspace

RUN corepack enable && corepack prepare pnpm@10.22.0 --activate

COPY pnpm-workspace.yaml package.json .npmrc tsconfig.base.json ./
COPY packages/shared-types/package.json ./packages/shared-types/
COPY apps/backend/widget-server/package.json ./apps/backend/widget-server/

RUN pnpm install --frozen-lockfile=false \
    --filter @dt/widget-server... \
    --filter @dt/shared-types...

COPY packages/shared-types ./packages/shared-types
COPY apps/backend/widget-server ./apps/backend/widget-server

# pnpm v10 默认只允许从开了 inject-workspace-packages 的 workspace 做 deploy，
# 否则报 ERR_PNPM_DEPLOY_NONINJECTED_WORKSPACE。改 .npmrc 会影响整个仓库的安装语义
# （硬链接会变成拷贝），所以这里只给 deploy 加 --legacy 保持原行为。
# 同时修正 @nestjs/swagger 插件在 monorepo 符号链接下生成的相对路径 require("../../../packages/shared-types/dist/...")，
# 使其指向容器内已部署的 @dt/shared-types 包。
RUN pnpm --filter @dt/shared-types build \
 && pnpm --filter @dt/widget-server build \
 && pnpm deploy --legacy --filter @dt/widget-server --prod /output \
 && node -e "const fs=require('fs'),path=require('path');const walk=(d)=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isDirectory())walk(p);else if(p.endsWith('.js')){const s=fs.readFileSync(p,'utf8');const r=s.replace(/require\([\"'](?:\.\.\/)+packages\/shared-types\/dist\/([^\"']+)[\"']\)/g,'require(\"@dt/shared-types/dist/\$1\")');if(r!==s)fs.writeFileSync(p,r);}}};walk('/output/dist');"

# ---------- runtime stage ----------
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production TZ=Asia/Shanghai

RUN apk add --no-cache curl tzdata \
 && addgroup -S app && adduser -S app -G app

COPY --from=builder --chown=app:app /output ./
# 基线迁移（InitSchema）与首次初始化脚本会读取 src/database/sql/01_schema.sql
COPY --from=builder --chown=app:app /workspace/apps/backend/widget-server/src/database/sql ./src/database/sql
RUN mkdir -p /app/uploads /app/logs && chown -R app:app /app/uploads /app/logs

USER app
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/v1/health || exit 1

CMD ["node", "dist/main.js"]
