FROM --platform=linux/arm64 node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM --platform=linux/arm64 node:20-alpine
RUN addgroup -S atlas && adduser -S atlas -G atlas
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=atlas:atlas /app/node_modules ./node_modules
COPY --from=build --chown=atlas:atlas /app/dist ./dist
COPY --from=build --chown=atlas:atlas /app/package.json ./package.json
USER atlas
EXPOSE 8080
CMD ["node", "dist/server.js"]
