#!/bin/sh
# Runs the Playwright E2E specs in the reference image (Playwright v1.65.1, Chromium) together with a coturn container, which the
# ICE specs (ice-restart.spec.ts) need (coturn.sh): coturn on a dedicated network, the Docker socket mounted so that the spec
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
network=aedes-e2e-$$
coturn=aedes-e2e-coturn-$$
secret=$(openssl rand -hex 32)

cleanup() {
  "$here/coturn.sh" stop "$network" "$coturn"
}
trap cleanup EXIT INT TERM

# the image and the options of coturn live in coturn.sh (the e2e job of CI starts it the same way); it prints the address of coturn
coturn_ip=$("$here/coturn.sh" start "$network" "$coturn" "$secret")

[ "$#" -gt 0 ] || set -- tests/e2e

docker run --rm --init --ipc=host --network "$network" \
  -v "$frontend:/work/frontend" -v "$binary:/work/aedes-linux:ro" -v /var/run/docker.sock:/var/run/docker.sock \
  -w /work/frontend \
  -e AEDES_E2E_BINARY=/work/aedes-linux \
  -e AEDES_E2E_TURN_URL="turn:$coturn_ip:3478?transport=udp" -e AEDES_E2E_TURN_SECRET="$secret" -e AEDES_E2E_TURN_CONTAINER="$coturn" \
  -e AEDES_E2E_HEAVY="${AEDES_E2E_HEAVY:-}" -e CI="${CI:-}" \
  "$playwright_image" node node_modules/@playwright/test/cli.js test "$@"
