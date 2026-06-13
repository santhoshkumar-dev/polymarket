# Node app image for the collection stack. Runs all 6 processes (4 collectors +
# window builder + label engine) under pm2-runtime (container-friendly pm2).
FROM node:20-slim

WORKDIR /app

# Install prod deps + pm2 globally (pm2 is a devDependency, excluded by --omit=dev).
COPY package*.json ./
RUN npm ci --omit=dev && npm install -g pm2 && npm cache clean --force

COPY . .
RUN mkdir -p logs

ENV NODE_ENV=production

# Ensure indexes exist (mongo is healthy via compose depends_on), then run the
# stack in the foreground. `exec` lets pm2-runtime receive signals as PID 1.
CMD ["sh", "-c", "node src/infra/initDb.js && exec pm2-runtime ecosystem.config.js"]
