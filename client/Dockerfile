# syntax=docker/dockerfile:1

# ==============================================================================
# Stage 1: Build React / Vite production bundle
# ==============================================================================
FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./

RUN npm ci --no-audit --no-fund

COPY index.html vite.config.js ./
COPY src ./src

# Default to same-origin reverse-proxy paths so all /api/, /health, and /socket.io/
# traffic routes through Nginx without exposing the backend service publicly.
ARG VITE_API_BASE_URL=/
ARG VITE_SOCKET_URL=/
ENV VITE_API_BASE_URL=${VITE_API_BASE_URL} \
    VITE_SOCKET_URL=${VITE_SOCKET_URL}

RUN npm run build

# ==============================================================================
# Stage 2: Minimal unprivileged Nginx static & reverse-proxy runtime image
# ==============================================================================
FROM nginxinc/nginx-unprivileged:1.27-alpine AS runtime

# Remove default site configuration and install NexusFlow production config
COPY --chown=nginx:nginx nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder --chown=nginx:nginx /app/dist /usr/share/nginx/html

# nginxinc/nginx-unprivileged already switches to non-root user `nginx` (uid 101)
USER nginx

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/nginx-health >/dev/null || exit 1

CMD ["nginx", "-g", "daemon off;"]
