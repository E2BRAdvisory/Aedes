#!/bin/sh
# The coturn of the ICE specs (ice-restart.spec.ts): one container on a dedicated Docker network. The single place that pins the image and
# the options, used by run-in-docker.sh (browsers in the Playwright container: the end-to-end gate of docs/release-checklist.md); on a Linux host
# the browsers can also reach the container address of a bridge network directly.
#
#   coturn.sh start <network> <container> <secret>   creates the network and the container; prints the IPv4 address of coturn
#   coturn.sh stop  <network> <container>            removes both (idempotent)
#
# No fixed subnet: Docker picks a free one, so concurrent runs (and the networks of other projects) cannot collide. Plain UDP, no TLS; no
# denied-peer-ip list: the relays of two browsers on this private network are coturn's own address.
set -eu

coturn_image='coturn/coturn:4.19.2-alpine3.24@sha256:974824bdefa8759b7aa4508daf5066fdd9f5411e925055b6132fb2904aecca01'

case "${1:-}" in
  start)
    network=${2:?usage: coturn.sh start <network> <container> <secret>}
    container=${3:?usage: coturn.sh start <network> <container> <secret>}
    secret=${4:?usage: coturn.sh start <network> <container> <secret>}
    docker network create "$network" >/dev/null
    docker run -d --name "$container" --network "$network" --entrypoint turnserver "$coturn_image" \
      --use-auth-secret --static-auth-secret="$secret" --realm=aedes --no-tls --listening-port=3478 \
      --min-port=49152 --max-port=49400 --fingerprint --no-cli --simple-log --log-file=stdout >/dev/null
    ip=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$network\").IPAddress}}" "$container")
    [ -n "$ip" ] || { echo "coturn.sh: coturn has no address on $network" >&2; exit 1; }
    echo "$ip"
    ;;
  stop)
    network=${2:?usage: coturn.sh stop <network> <container>}
    container=${3:?usage: coturn.sh stop <network> <container>}
    docker rm -f "$container" >/dev/null 2>&1 || true
    docker network rm "$network" >/dev/null 2>&1 || true
    ;;
  *)
    echo "usage: coturn.sh start <network> <container> <secret> | stop <network> <container>" >&2
    exit 2
    ;;
esac
