# syntax=docker/dockerfile:1

# ==============================================================================
# Stage 1: Install production-only dependencies
# ==============================================================================
FROM node:22-alpine AS deps

WORKDIR /app

COPY package.json package-lock.json ./

RUN npm ci --omit=dev --no-audit --no-fund \
  && npm cache clean --force

# ==============================================================================
# Stage 2: Minimal non-root production runtime image
# ==============================================================================
FROM node:22-alpine AS runtime

ENV NODE_ENV=production \
    PORT=5000

WORKDIR /app

# Copy production dependencies and application source owned by non-root user `node`
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json server.js ./
COPY --chown=node:node src ./src

# Drop root privileges (official node image provides uid/gid 1000 `node`)
USER node

EXPOSE 5000

# Verify Express server is up AND MongoDB connection is healthy (HTTP 200)
HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD node -e "const http=require('http');const port=process.env.PORT||5000;const req=http.get('http://127.0.0.1:'+port+'/health',(res)=>{res.resume();process.exit(res.statusCode===200?0:1);});req.on('error',()=>process.exit(1));req.setTimeout(4000,()=>{req.destroy();process.exit(1);});"

CMD ["node", "server.js"]
