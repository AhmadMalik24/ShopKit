# syntax=docker/dockerfile:1
FROM node:22-alpine AS production-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-alpine AS development
WORKDIR /app
ENV NODE_ENV=development
COPY package.json package-lock.json ./
RUN npm ci
COPY --chown=node:node server.js ./
COPY --chown=node:node src ./src
USER node
EXPOSE 3000
CMD ["npm", "run", "dev"]

# Short-lived deployment job; intentionally includes sequelize-cli.
FROM development AS migrations
ENV NODE_ENV=production
CMD ["npm", "run", "migrate"]

FROM node:22-alpine AS production
WORKDIR /app
ENV NODE_ENV=production PORT=3000
COPY --from=production-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json server.js ./
COPY --chown=node:node src ./src
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
