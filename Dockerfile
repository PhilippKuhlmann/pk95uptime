# Stage 1: the web interface. Both build stages run on the platform of the builder.
FROM --platform=$BUILDPLATFORM node:26-slim AS web
WORKDIR /src
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY shared ./shared
COPY web ./web
RUN npm run build

# Stage 2: the program, with the interface embedded. Pure Go (modernc.org/sqlite), so it is static
# and cross-compiles without cgo.
FROM --platform=$BUILDPLATFORM golang:1.26.12-trixie AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY main.go package.json ./
COPY internal ./internal
COPY --from=web /src/dist ./dist
ARG TARGETOS=linux
ARG TARGETARCH=amd64
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -ldflags "-s -w" -o /out/pk95uptime .

# Stage 3: the image that runs.
FROM debian:trixie-slim
# The data of versions up to 1.8 belongs to uid and gid 1000, so the user keeps these numbers.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates iputils-ping \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 1000 uptime \
  && useradd --uid 1000 --gid uptime --no-create-home --home-dir /data --shell /usr/sbin/nologin uptime \
  && mkdir /data && chown uptime:uptime /data
COPY --from=build /out/pk95uptime /usr/local/bin/pk95uptime

# The release version (from the tag v1.2.3, see .github/workflows/image.yml). The app reports it
# to PK95 Core in /core/manifest and /core/health; empty means the version in package.json.
ARG VERSION=""
LABEL org.opencontainers.image.version=$VERSION
ENV APP_VERSION=$VERSION \
    DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=3001

# A named volume takes over the owner of this directory on first use.
VOLUME /data
USER uptime

# 3001: admin, API, push and PK95 Core. 3002: only the public status pages, when PUBLIC_PORT=3002.
EXPOSE 3001 3002
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["/usr/local/bin/pk95uptime", "healthcheck"]

ENTRYPOINT ["/usr/local/bin/pk95uptime"]
