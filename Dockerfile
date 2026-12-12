# Stage 1: build the web interface (needs the dev dependencies).
FROM node:26-slim AS build
WORKDIR /opt/pk95-uptime
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY shared ./shared
COPY web ./web
RUN npm run build

# Stage 2: production dependencies only.
FROM node:26-slim AS deps
WORKDIR /opt/pk95-uptime
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Stage 3: the image that runs. TypeScript runs directly through Node's type stripping,
# so server/ and shared/ are copied as they are.
FROM node:26-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends iputils-ping \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/pk95-uptime
# The release version (from the tag v1.2.3, see .github/workflows/image.yml). The app reports it
# to PK95 Core in /core/manifest and /core/health; empty means the version in package.json.
ARG VERSION=""
LABEL org.opencontainers.image.version=$VERSION
ENV NODE_ENV=production \
    APP_VERSION=$VERSION \
    DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=3001

COPY package.json ./
COPY --from=deps /opt/pk95-uptime/node_modules ./node_modules
COPY --from=build /opt/pk95-uptime/dist ./dist
COPY shared ./shared
COPY server ./server

# A named volume takes over the owner of this directory on first use.
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node

# 3001: admin, API, push and PK95 Core. 3002: only the public status pages, when PUBLIC_PORT=3002.
EXPOSE 3001 3002
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "server/index.ts"]
