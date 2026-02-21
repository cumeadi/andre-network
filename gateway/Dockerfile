FROM node:20-alpine AS builder
WORKDIR /app
COPY package.json tsconfig.json ./
RUN yarn install --frozen-lockfile
COPY src ./src
RUN yarn build

FROM node:20-alpine
WORKDIR /app
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
EXPOSE 3001
CMD ["node", "dist/index.js"]
