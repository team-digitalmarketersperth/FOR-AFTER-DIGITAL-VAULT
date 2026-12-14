# Backup runner for scripts/ops/vault-backup.mjs (a Railway cron service; build context: for-after-backend).
# pg_dump must be at least the server's major version (Railway Postgres 18), so the client comes from PGDG.
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
 && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc | gpg --dearmor -o /usr/share/keyrings/pgdg.gpg \
 && echo "deb [signed-by=/usr/share/keyrings/pgdg.gpg] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update && apt-get install -y --no-install-recommends postgresql-client-18 \
 && apt-get purge -y curl gnupg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
# Same npm as CI: the lockfile is written by npm 11.
RUN npm install -g npm@11.20.0 && npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY scripts/ops/vault-backup.mjs scripts/ops/
USER node
CMD ["node", "scripts/ops/vault-backup.mjs", "backup"]
