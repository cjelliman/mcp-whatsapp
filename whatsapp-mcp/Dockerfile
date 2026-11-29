# Stage 1: Build TypeScript
FROM node:24-slim AS builder

WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

COPY src ./src
RUN npm run build

# Stage 2: Minimal hardened runtime
FROM node:24-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production \
    WHATSAPP_MCP_DATA_DIR=/data \
    WHATSAPP_MCP_HOST=0.0.0.0 \
    WHATSAPP_MCP_PORT=3456 \
    WHATSAPP_MCP_ENABLE_SEND=false \
    WHATSAPP_MCP_STRICT_READONLY=true \
    WHATSAPP_MCP_ALLOWLIST_ENABLED=true \
    WHATSAPP_MCP_ALLOWLIST_FILE=/data/allowed_contacts.json

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist

RUN mkdir -p /data && chown -R node:node /app /data

USER node
EXPOSE 3456

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3456/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--no-warnings=ExperimentalWarning", "dist/http.js"]
