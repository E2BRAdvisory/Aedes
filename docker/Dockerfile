# syntax=docker/dockerfile:1.7
#
# Aedes: multi-stage image. Build context = repository root:
#   docker build -f docker/Dockerfile -t aedes:dev .
#   docker build -f docker/Dockerfile --build-arg VERSION=1.8.0 --build-arg COMMIT=$(git rev-parse --short HEAD) \
#                --build-arg CREATED=$(git log -1 --format=%cI) -t aedes:1.8.0 .
#
# Build args are NOT secrets (version, commit, timestamp only). No secret enters a layer: the server takes
# AEDES_AUTH_SECRET (and AEDES_TURN_SECRET, ...) from the environment or from *_FILE mounts at run time.
#
# Run (minimum: the root secret; everything else has defaults, see docker/config.example.yaml):
#   docker run --rm --read-only -p 3000:3000 -e AEDES_AUTH_SECRET=$(openssl rand -hex 32) aedes:dev
# A read-only root FS needs no tmpfs: the server keeps all state in memory and writes only to stdout/stderr (INV-3).
# A config file can be mounted read-only and selected with AEDES_CONFIG=/etc/aedes/config.yaml.
#
# Compose healthcheck (the image has no shell and no curl; HEALTHCHECK below is inherited, this is the explicit form):
#   healthcheck:
#     test: ["CMD", "/aedes", "healthcheck"]
#     interval: 30s
#     timeout: 5s
#     start_period: 10s
#     retries: 3
# `aedes healthcheck` reads the same config/env as the server (port from server.listen or --listen), GETs /healthz on
# the loopback and exits 0 only on 200. IMPORTANT (compose, P6-T02): http.ip_allow must admit the loopback
# (127.0.0.1 and ::1), otherwise the probe gets 403 and the container stays unhealthy. With server.tls the
# certificate is verified, except when the target is loopback.
#
# Base images are pinned by tag AND digest (deviation from 05 P6-T01, which says node:22 / golang:1.23: the module needs
# Go >= 1.26.0 with toolchain go1.26.11, and the release builds with Node 24). Refresh digests deliberately.
#
# Multi-arch (linux/amd64, linux/arm64): the web and build stages run on the BUILDER's architecture (--platform=$BUILDPLATFORM) and the
# Go stage cross-compiles for TARGETOS/TARGETARCH (static, CGO off), so `docker buildx build --platform linux/amd64,linux/arm64`
# needs no emulation: the runtime stage only copies files. .github/workflows/release.yml builds and pushes the image this way.

# ---- Stage 1: frontend bundle -------------------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS web
ENV CI=1 YARN_ENABLE_TELEMETRY=0
WORKDIR /src/frontend
# Corepack provides Yarn 4.18.1 (packageManager in package.json).
COPY frontend/package.json frontend/yarn.lock frontend/.yarnrc.yml ./
RUN corepack enable && yarn install --immutable
COPY frontend/ ./
# --no-copy: the bundle stays in /src/frontend/dist; the Go stage copies it into the embed directory.
RUN yarn build --no-copy

# ---- Stage 2: static Go binary --------------------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM golang:1.26.11-bookworm@sha256:dc40a13b61304647ed7e5d581d246b86413dfc29d63c6d018310feb93cd98fc0 AS build
ARG VERSION=dev
ARG COMMIT=unknown
# set by BuildKit from --platform (empty with the legacy builder: Go then builds for the host)
ARG TARGETOS
ARG TARGETARCH
ENV CGO_ENABLED=0 GOFLAGS=-mod=readonly GOTOOLCHAIN=local
WORKDIR /src/backend
COPY backend/go.mod backend/go.sum ./
RUN go mod download
COPY backend/ ./
# The embedded bundle (go:embed all:dist); .keep is replaced by the real files.
COPY --from=web /src/frontend/dist/ ./internal/web/dist/
RUN GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -buildvcs=false \
      -ldflags "-s -w \
        -X github.com/E2BRAdvisory/aedes/backend/internal/buildinfo.Version=${VERSION} \
        -X github.com/E2BRAdvisory/aedes/backend/internal/buildinfo.Commit=${COMMIT}" \
      -o /out/aedes ./cmd/server

# ---- Stage 3: runtime -----------------------------------------------------------------------------------------------
FROM gcr.io/distroless/static:nonroot@sha256:aafe993665bf6200db38a02c11a9351e782a84b6a45e7f33b6695638c88e3931
ARG VERSION=dev
ARG COMMIT=unknown
ARG CREATED=1970-01-01T00:00:00Z
LABEL org.opencontainers.image.title="Aedes" \
      org.opencontainers.image.description="Self-hosted WebRTC full-mesh video conferencing (signaling, rooms, auth, TURN credentials, AI gateway)" \
      org.opencontainers.image.source="https://github.com/E2BRAdvisory/aedes" \
      org.opencontainers.image.revision="${COMMIT}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.created="${CREATED}"
COPY --from=build /out/aedes /aedes
USER 65532:65532
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["/aedes", "healthcheck"]
ENTRYPOINT ["/aedes"]
