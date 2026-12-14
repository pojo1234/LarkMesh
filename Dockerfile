FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json yarn.lock ./
RUN corepack yarn install --frozen-lockfile --production
COPY src ./src
COPY scripts ./scripts
COPY db ./db
COPY skills ./skills
RUN mkdir -p /data/larkmesh && chown node:node /data/larkmesh
ENV HOST=0.0.0.0 PORT=8080 LARKMESH_DATA_DIR=/data/larkmesh
USER node
EXPOSE 8080
CMD ["node", "--import", "tsx", "src/app.ts"]
