# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/mhmdacyl/WebCat" \
      org.opencontainers.image.title="WebCat" \
      org.opencontainers.image.description="Self-hosted web app deployments with a browser dashboard and MCP."

ENV NODE_ENV=production \
    WEBCAT_BIND_ADDRESS=0.0.0.0 \
    WEBCAT_DATA_DIR=/data
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY public ./public
COPY ["WebCat Globe Orbit Logo.png", "./WebCat Globe Orbit Logo.png"]
RUN mkdir -p /data && chown node:node /data

USER node
VOLUME ["/data"]
EXPOSE 8787 8788 8789
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/healthz').then(r => { if (!r.ok) process.exitCode = 1; }).catch(() => { process.exitCode = 1; })"]
CMD ["node", "dist/main.js"]
