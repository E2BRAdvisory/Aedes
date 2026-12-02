#!/bin/sh
# Runs the Playwright E2E specs in the reference image (Playwright v1.65.1, Chromium) together with a coturn container, which the
# ICE specs (ice-restart.spec.ts) need: coturn on a dedicated network at a fixed address, the Docker socket mounted so that the spec
# can stop and start it. The server under test is the Linux binary you pass (build it with GOOS=linux, e.g.
# `GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go -C backend build -o /tmp/aedes-linux ./cmd/server` after `yarn --cwd frontend build`).
#
#   frontend/tests/e2e/run-in-docker.sh <linux-binary> [playwright test arguments...]
#   AEDES_E2E_HEAVY=1 frontend/tests/e2e/run-in-docker.sh /tmp/aedes-linux tests/e2e/resume.spec.ts tests/e2e/ice-restart.spec.ts
#
# Without arguments after the binary the whole suite runs. The network and the coturn container are removed on exit.
# Security: the Playwright container gets /var/run/docker.sock (the ICE specs stop and start coturn through it), which is root on the
# Docker daemon. Fine on a developer machine; on a shared CI runner use a dedicated, disposable Docker host.
set -eu

binary=${1:?usage: run-in-docker.sh <linux-binary> [playwright test arguments...]}
shift
here=$(cd "$(dirname "$0")" && pwd)
frontend=$(cd "$here/../.." && pwd)

playwright_image=mcr.microsoft.com/playwright:v1.65.1-noble
coturn_image='coturn/coturn:4.19.2-alpine3.24@sha256:974824bdefa8759b7aa4508daf5066fdd9f5411e925055b6132fb2904aecca01'
network=aedes-e2e-$$
coturn=aedes-e2e-coturn-$$
secret=$(openssl rand -hex 32)

cleanup() {
  docker rm -f "$coturn" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

# No fixed subnet: Docker picks a free one, so concurrent runs (and the networks of other projects) cannot collide. The address of
# coturn is read back after it started.
docker network create "$network" >/dev/null
# Plain UDP, no TLS; no denied-peer-ip list: the relays of two browsers on this private network are coturn's own address.
docker run -d --name "$coturn" --network "$network" --entrypoint turnserver "$coturn_image" \
  --use-auth-secret --static-auth-secret="$secret" --realm=aedes --no-tls --listening-port=3478 \
  --min-port=49152 --max-port=49400 --fingerprint --no-cli --simple-log --log-file=stdout >/dev/null

coturn_ip=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$network\").IPAddress}}" "$coturn")
[ -n "$coturn_ip" ] || { echo "run-in-docker.sh: coturn has no address on $network" >&2; exit 1; }

[ "$#" -gt 0 ] || set -- tests/e2e

docker run --rm --init --ipc=host --network "$network" \
  -v "$frontend:/work/frontend" -v "$binary:/work/aedes-linux:ro" -v /var/run/docker.sock:/var/run/docker.sock \
  -w /work/frontend \
  -e AEDES_E2E_BINARY=/work/aedes-linux \
  -e AEDES_E2E_TURN_URL="turn:$coturn_ip:3478?transport=udp" -e AEDES_E2E_TURN_SECRET="$secret" -e AEDES_E2E_TURN_CONTAINER="$coturn" \
  -e AEDES_E2E_HEAVY="${AEDES_E2E_HEAVY:-}" -e CI="${CI:-}" \
  "$playwright_image" node node_modules/@playwright/test/cli.js test "$@"
