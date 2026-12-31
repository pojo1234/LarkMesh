FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json yarn.lock ./
COPY packages ./packages
COPY apps/web ./apps/web
COPY apps/server ./apps/server
RUN corepack yarn install --frozen-lockfile --production
COPY scripts ./scripts
COPY skills ./skills
RUN mkdir -p /data/dofinch /data/larkmesh && chown node:node /data/dofinch /data/larkmesh
# 保留原挂载点。镜像默认使用低优先级的旧变量，以免覆盖已部署的自定义路径。
ENV DATABASE_DRIVER=postgres HOST=0.0.0.0 PORT=8080 LARKMESH_DATA_DIR=/data/larkmesh LARKMESH_DEFAULT_WORKSPACE=/data/larkmesh/workspace
USER node
EXPOSE 8080
CMD ["node", "--import", "tsx", "apps/server/src/main.ts"]
