FROM node:24-bookworm-slim

# Chromium من مستودعات Debian أخف من تنزيل متصفح Playwright كامل
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium fonts-noto-core fonts-noto-color-emoji ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV CHROMIUM_PATH=/usr/bin/chromium \
    PORT=4174 \
    NODE_ENV=production

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY public ./public
COPY scripts ./scripts
RUN mkdir -p output && chown -R node:node /app
USER node

EXPOSE 4174
CMD ["node", "src/server.js"]
