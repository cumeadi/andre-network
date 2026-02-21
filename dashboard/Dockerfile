FROM node:20-alpine AS builder
WORKDIR /app
COPY package.json tsconfig.json tsconfig.node.json vite.config.ts ./
COPY tailwind.config.js postcss.config.js ./
RUN yarn install --frozen-lockfile
COPY index.html ./
COPY src ./src
RUN yarn build

# Serve the static build with nginx
FROM nginx:alpine
COPY --from=builder /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
