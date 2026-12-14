FROM node:24-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server.mjs wisp.mjs ./

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=6001
ENV WISP_PATH=/
ENV WISP_TRUST_PROXY=1

USER node
EXPOSE 6001

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/healthz >/dev/null || exit 1

CMD ["node", "server.mjs"]
