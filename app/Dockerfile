# ==========================================
# STAGE 1: Build & Compile Stage
# ==========================================
FROM node:22-alpine AS builder

WORKDIR /usr/src/app

# Install dependencies needed for compilation
COPY package*.json tsconfig.json ./
RUN npm ci

# Copy application source code and compile TypeScript to JavaScript
COPY src/ ./src/
RUN npm run build

# Prune development dependencies to minimize attack surface
RUN npm prune --omit=dev

# ==========================================
# STAGE 2: Hardened Production Runtime
# ==========================================
FROM node:22-alpine AS runner

# Label metadata for OCI compliance and auditability
LABEL org.opencontainers.image.title="platform-api" \
      org.opencontainers.image.description="Cloud Platform Health & Telemetry Microservice" \
      org.opencontainers.image.source="https://github.com/mr-ffo2/cloud-platform-pipeline"

WORKDIR /usr/src/app

ENV NODE_ENV=production
ENV PORT=8080

# Security: Never run containers as root (UID 0).
# Alpine Node image provides a pre-configured unprivileged 'node' user (UID 1000).
RUN chown -R node:node /usr/src/app

# Copy only production dependencies and compiled artifacts from the builder stage
COPY --chown=node:node --from=builder /usr/src/app/node_modules ./node_modules
COPY --chown=node:node --from=builder /usr/src/app/dist ./dist
COPY --chown=node:node --from=builder /usr/src/app/package.json ./package.json

# Switch to unprivileged user
USER node

# Expose microservice listening port
EXPOSE 8080

# Container entry point
CMD ["node", "dist/index.js"]
