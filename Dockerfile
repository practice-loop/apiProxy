# syntax=docker/dockerfile:1
FROM node:24-alpine
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 DATABASE_PATH=/app/data/gateway.db
RUN apk add --no-cache su-exec
WORKDIR /app
COPY package.json ./
COPY src ./src
# Manual version sync validates candidate headers in an isolated Node process.
COPY test/fingerprint.test.js ./test/
COPY public ./public
COPY scripts/docker-entrypoint.sh scripts/healthcheck.mjs ./scripts/
RUN sed -i 's/\r$//' scripts/docker-entrypoint.sh && chmod +x scripts/docker-entrypoint.sh \
    && mkdir -p /app/data && chown -R node:node /app
# Start as root so a root-owned Railway volume can be prepared, then the
# entrypoint drops to node. No variables are required for this to work.
USER root
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 CMD ["node", "scripts/healthcheck.mjs"]
ENTRYPOINT ["/app/scripts/docker-entrypoint.sh"]
CMD ["node", "--env-file-if-exists=.env", "src/server.js"]
