#!/usr/bin/env bash
# Aedes on a local k3d cluster: build the image, create the cluster, deploy, suspend, resume, delete.
#
#   scripts/local/k3d.sh up       build aedes:<version> from the working tree, create the cluster, deploy
#   scripts/local/k3d.sh stop     suspend the cluster (containers stopped, state kept)
#   scripts/local/k3d.sh start    resume a suspended cluster and re-check the deployment
#   scripts/local/k3d.sh restart  restart the Aedes deployment (e.g. after a new image: run "up" again instead)
#   scripts/local/k3d.sh status   cluster, pods and readiness
#   scripts/local/k3d.sh logs     follow the server logs
#   scripts/local/k3d.sh down     delete the cluster and the local state directory
#
# The cluster uses its own kubeconfig in the state directory and never touches ~/.kube/config. Every kubectl call goes
# through that file and checks the context first. Manifests are derived from deploy/kubernetes/ (namespace, ConfigMap,
# Deployment, Service) with local values; coturn is not deployed (on one machine browsers connect directly).
#
# Environment: AEDES_K3D_CLUSTER (default aedes), AEDES_K3D_PORT (8080), AEDES_K3D_HOST (aedes.localhost),
# AEDES_K3D_STATE ($HOME/.aedes-k3d/<cluster>), AEDES_K3D_VERSION (git describe of HEAD), AEDES_K3D_SKIP_BUILD=1 reuses the
# local image.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
CLUSTER=${AEDES_K3D_CLUSTER:-aedes}
PORT=${AEDES_K3D_PORT:-8080}
HOST=${AEDES_K3D_HOST:-aedes.localhost}
STATE=${AEDES_K3D_STATE:-$HOME/.aedes-k3d/$CLUSTER}
VERSION=${AEDES_K3D_VERSION:-$(git -C "$ROOT" describe --tags --always --dirty)}
IMAGE="aedes:$VERSION"
KCFG="$STATE/kubeconfig"
URL="http://$HOST:$PORT"

log() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null || die "$1 is required"; }

exists() { k3d cluster list "$CLUSTER" >/dev/null 2>&1; }

kc() {
  [ -f "$KCFG" ] || die "no kubeconfig at $KCFG (run: $0 up)"
  local ctx
  ctx=$(KUBECONFIG="$KCFG" kubectl config current-context)
  [ "$ctx" = "k3d-$CLUSTER" ] || die "unexpected kubectl context '$ctx' in $KCFG"
  KUBECONFIG="$KCFG" kubectl "$@"
}

write_kubeconfig() {
  mkdir -p "$STATE"
  k3d kubeconfig get "$CLUSTER" >"$KCFG"
  chmod 600 "$KCFG"
}

render_manifests() {
  local src="$ROOT/deploy/kubernetes" out="$STATE/manifests"
  mkdir -p "$out"
  # config.yaml: keep the aedes namespace and the ConfigMap, drop the coturn namespace; local URL, no TURN.
  awk 'BEGIN{RS="\n---\n"; ORS="\n---\n"} !/name: aedes-turn/' "$src/config.yaml" |
    sed -e "s|public_url: .*|public_url: $URL|" \
        -e 's|turn_urls: .*|turn_urls: []|' >"$out/config.yaml"
  sed -e "s|image: ghcr.io/e2bradvisory/aedes:.*|image: $IMAGE|" \
      -e 's|imagePullPolicy: .*|imagePullPolicy: IfNotPresent|' "$src/deployment.yaml" >"$out/deployment.yaml"
  cp "$src/service.yaml" "$out/service.yaml"
  local svcport
  svcport=$(awk '/^[[:space:]]*port:/{print $2; exit}' "$src/service.yaml")
  cat >"$out/ingress.yaml" <<EOF
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: aedes
  namespace: aedes
spec:
  ingressClassName: traefik
  rules:
    - host: $HOST
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: aedes
                port:
                  number: $svcport
EOF
}

# The server must trust only the ingress controller. On k3d traffic reaches Traefik through the node (10.42.0.1), so
# trusting the whole pod CIDR would hide every client; trust the Traefik pod address instead. It changes when Traefik
# restarts, so it is recomputed on every up/start.
sync_trusted_proxy() {
  local ip=""
  for _ in $(seq 1 60); do
    ip=$(kc -n kube-system get pods -l app.kubernetes.io/name=traefik -o jsonpath='{.items[0].status.podIP}' 2>/dev/null || true)
    [ -n "$ip" ] && break
    sleep 2
  done
  [ -n "$ip" ] || die "Traefik pod address not found"
  sed -i.bak -E "s|trusted_proxies: .*|trusted_proxies: [\"$ip/32\"]|" "$STATE/manifests/config.yaml" && rm -f "$STATE/manifests/config.yaml.bak"
  kc apply -f "$STATE/manifests/config.yaml" >/dev/null
  log "trusted proxy: $ip/32 (Traefik)"
}

ensure_secret() {
  if ! kc -n aedes get secret aedes-secrets >/dev/null 2>&1; then
    kc -n aedes create secret generic aedes-secrets \
      --from-literal=auth-secret="$(openssl rand -hex 32)" \
      --from-literal=turn-secret="$(openssl rand -hex 32)" >/dev/null
    log "secret aedes-secrets created (random values, kept only in the cluster)"
  fi
}

wait_ready() {
  kc -n aedes rollout status deploy/aedes --timeout=180s
  for _ in $(seq 1 30); do
    if curl -sf "$URL/readyz" >/dev/null; then log "ready: $URL"; return 0; fi
    sleep 2
  done
  die "$URL/readyz did not answer 200"
}

build_image() {
  if [ "${AEDES_K3D_SKIP_BUILD:-}" = 1 ] && docker image inspect "$IMAGE" >/dev/null 2>&1; then
    log "reusing local image $IMAGE"
  else
    log "building $IMAGE"
    docker build -f "$ROOT/docker/Dockerfile" -t "$IMAGE" \
      --build-arg VERSION="$VERSION" --build-arg COMMIT="$(git -C "$ROOT" rev-parse --short=7 HEAD)" "$ROOT"
  fi
  k3d image import "$IMAGE" -c "$CLUSTER"
}

cmd_up() {
  need k3d; need kubectl; need docker; need openssl; need curl
  if exists; then
    log "cluster $CLUSTER exists"
    k3d cluster start "$CLUSTER" >/dev/null 2>&1 || true
  else
    log "creating cluster $CLUSTER (port $PORT)"
    k3d cluster create "$CLUSTER" --agents 0 -p "$PORT:80@loadbalancer" \
      --kubeconfig-update-default=false --kubeconfig-switch-context=false --wait
  fi
  write_kubeconfig
  build_image
  render_manifests
  kc apply -f "$STATE/manifests/config.yaml" >/dev/null
  ensure_secret
  sync_trusted_proxy
  kc apply -f "$STATE/manifests/deployment.yaml" -f "$STATE/manifests/service.yaml" -f "$STATE/manifests/ingress.yaml" >/dev/null
  kc -n aedes rollout restart deploy/aedes >/dev/null
  wait_ready
  log "open $URL (kubeconfig: $KCFG)"
}

cmd_stop() {
  exists || die "cluster $CLUSTER does not exist"
  k3d cluster stop "$CLUSTER"
  log "suspended; resume with: $0 start"
}

cmd_start() {
  exists || die "cluster $CLUSTER does not exist (run: $0 up)"
  k3d cluster start "$CLUSTER" --wait
  write_kubeconfig
  [ -f "$STATE/manifests/config.yaml" ] || die "no rendered manifests in $STATE (run: $0 up)"
  sync_trusted_proxy
  kc -n aedes rollout restart deploy/aedes >/dev/null
  wait_ready
}

cmd_restart() {
  kc -n aedes rollout restart deploy/aedes >/dev/null
  wait_ready
}

cmd_status() {
  k3d cluster list "$CLUSTER" || true
  if exists && [ -f "$KCFG" ]; then
    kc -n aedes get pods,svc,ingress 2>/dev/null || true
    if curl -sf "$URL/readyz" >/dev/null; then echo "readyz: ok ($URL)"; else echo "readyz: not answering ($URL)"; fi
  fi
}

cmd_logs() { kc -n aedes logs -f deploy/aedes; }

cmd_down() {
  if exists; then k3d cluster delete "$CLUSTER"; else log "cluster $CLUSTER does not exist"; fi
  rm -rf "$STATE"
  log "removed $STATE (local image $IMAGE kept: docker image rm $IMAGE)"
}

case "${1:-}" in
  up) cmd_up ;;
  stop) cmd_stop ;;
  start) cmd_start ;;
  restart) cmd_restart ;;
  status) cmd_status ;;
  logs) cmd_logs ;;
  down) cmd_down ;;
  *) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
