# Self-hosting Aedes

This guide takes you from a clean machine to a server that other people can join from the Internet, and then covers
what you will meet later: webhooks, demos through a tunnel, legacy environment variables, and upgrades.

Contents

1. [What you are deploying](#what-you-are-deploying)
2. [Quick start with Docker Compose](#quick-start-with-docker-compose)
3. [Configuration](#configuration)
4. [TLS and reverse proxy](#tls-and-reverse-proxy)
5. [TURN (coturn) and the firewall](#turn-coturn-and-the-firewall)
6. [Optional services: AI, mail, metrics](#optional-services-ai-mail-metrics)
7. [Webhooks](#webhooks)
8. [Demos through ngrok](#demos-through-ngrok)
9. [Legacy environment variables](#legacy-environment-variables)
10. [Upgrades and restarts](#upgrades-and-restarts)
11. [Kubernetes](#kubernetes)
12. [Troubleshooting](#troubleshooting)

## What you are deploying

Two containers:

| Service | What it does | Network |
|---|---|---|
| `aedes` | The server: web app, REST API, WebSocket signaling, room state, authentication, TURN credentials, AI gateway. One static binary in a distroless image, read-only root filesystem, no shell. | TCP 3000, published on `127.0.0.1` by default |
| `coturn` | The TURN relay for participants that cannot reach each other directly. | UDP and TCP 3478, UDP relay range (49152-65535 by default) |

Media never goes through `aedes`: the browsers send it to each other. When a direct path exists (the usual case) coturn
carries nothing. Aedes keeps all room state in memory: there is no database to back up. What you keep is the
configuration file and the two secrets.

A full mesh sends N-1 copies of every stream from each browser. Plan for rooms of 4 to 8 people; `room.max_participants`
defaults to 8 and cannot be set above 64 (the room snapshot every joiner receives must fit one 1 MiB frame; a value
above 64 is refused at start-up). `room.ban_by_ip` and `room.noise_suppression_default` are accepted but not applied yet (the server warns at start-up when
they are set). `room.breakout.enabled`, `room.breakout.max_rooms` (at most 20) and `room.breakout.max_minutes` (at most 240) set the breakout rooms; `room.max_participants` bounds every room of a breakout session and the session as a whole (the members of the main room and of its sub-rooms together). `room.polls.*` and `room.whiteboard.*` lower the quotas of the protocol (20 polls of up to 10 options, 5000
whiteboard objects of up to 512 KiB, 16 MiB per board); the defaults are the protocol quotas (`room.whiteboard.max_objects: 5000`), and `0` or a larger value is the protocol quota too.

## Quick start with Docker Compose

Requirements: Docker with Compose v2 (2.24 or newer if you use the Docker Desktop override), `openssl`, and a machine whose
UDP ports you control if you want participants from outside your network.

```sh
git clone https://github.com/E2BRAdvisory/aedes.git
cd aedes
cp docker/.env.example docker/.env
```

Edit `docker/.env`. Two values are mandatory and must be different random strings of at least 32 characters:

```sh
sed -i.bak "s|^AEDES_AUTH_SECRET=.*|AEDES_AUTH_SECRET=$(openssl rand -hex 32)|; s|^TURN_SECRET=.*|TURN_SECRET=$(openssl rand -hex 32)|" docker/.env && rm docker/.env.bak
```

| Variable in `docker/.env` | Meaning |
|---|---|
| `AEDES_AUTH_SECRET` | Root secret. Session cookies, tokens and connect tickets are signed with keys derived from it. Rotating it signs everybody out. |
| `TURN_SECRET` | Shared by coturn and Aedes (`turn.secret`). Aedes mints credentials from it; coturn verifies them with the same value. It never reaches the browser. |
| `AEDES_TURN_HOST` | Name or address the **browsers** use to reach coturn. Default `localhost` is only good for trying on one machine. |
| `AEDES_SERVER_PUBLIC_URL` | The `https://` address of the site. Empty means `http://localhost:<port>`. |
| `AEDES_SERVER_TRUSTED_PROXIES` | Address or CIDR of your reverse proxy as Aedes sees it. Empty if clients connect directly. |
| `AEDES_BIND`, `AEDES_PORT` | Where the server is published. Default `127.0.0.1:3000`. |
| `TURN_EXTERNAL_IP`, `TURN_ALLOWED_PEER_IP`, `TURN_MIN_PORT`, `TURN_MAX_PORT` | coturn: see [TURN and the firewall](#turn-coturn-and-the-firewall). |
| `AEDES_VERSION`, `AEDES_COMMIT` | Tag and label of the image you build. |
| `AEDES_CONFIG_FILE` | The file mounted as `/etc/aedes/config.yaml` (default: the annotated example). |

Start it. On Linux coturn runs with host networking:

```sh
docker compose -f docker/docker-compose.yml up -d --build
```

On Docker Desktop (macOS, Windows) host networking is the network of Docker's virtual machine, not of your computer,
so coturn would be unreachable. Use the override, which publishes a small port range instead:

```sh
docker compose -f docker/docker-compose.yml -f docker/docker-compose.desktop.yml up -d --build
```

The override is for trying the stack on one machine, not for production: the relay range is 200 ports, and the relay
address coturn announces is the Docker bridge address, which coturn itself refuses as a relay target. Two browsers on the
same machine connect directly and need no relay.

Check it:

```sh
curl -sf http://127.0.0.1:3000/readyz        # 200 when ready (503 while starting or draining)
docker compose -f docker/docker-compose.yml ps    # both services "healthy"
```

Open `http://localhost:3000`, create a room, and join it from a second browser window.

> **Shutdown:** on SIGTERM the server stops accepting WebSocket upgrades and connect tokens (503 with `Retry-After: 2`,
> `/readyz` 503), tells every participant to reconnect (`session.shutdown`, a random delay of 1 to 5 seconds per
> connection), closes the sockets one second later (4010), then drains HTTP and flushes the webhook queue. The whole
> sequence is bound by `server.shutdown_timeout` (10 s by default; the rooms get 6/10 of it, the HTTP drain what is left
> of 9/10). Below `server.shutdown_timeout: 2.5s` the server warns at start-up: the rooms' share is then too short for
> the full one-second wait before the close, which is shortened to fit.

Useful afterwards:

```sh
docker compose -f docker/docker-compose.yml logs -f aedes     # JSON log lines
docker compose -f docker/docker-compose.yml down              # stop (add -v to drop the optional-profile volumes)
```

Add the `-f docker/docker-compose.desktop.yml` pair to each command if you started the stack that way.

If the `aedes` container exits at once, read its log: the server validates the whole configuration at start and lists
every problem (a missing or placeholder secret, an unknown key, a URL without its secret) before it quits.

Without Compose, the image runs on its own, without a TURN relay (direct connections only). Every release is also published
as `ghcr.io/e2bradvisory/aedes:<version>` (linux/amd64 and linux/arm64; `latest` follows the highest stable release), so
`docker run ... ghcr.io/e2bradvisory/aedes:<version>` works without a build; to build it yourself:

```sh
docker build -f docker/Dockerfile -t aedes:dev .
docker run --rm --read-only -p 3000:3000 -e AEDES_AUTH_SECRET=$(openssl rand -hex 32) aedes:dev
```

Kubernetes manifests are in [`deploy/kubernetes/`](../deploy/kubernetes/), and every release also publishes a Helm chart
(`oci://ghcr.io/e2bradvisory/charts/aedes`, source in [`deploy/helm/`](../deploy/helm/)); see [Kubernetes](#kubernetes) below.

## Configuration

Settings come from three places, later wins: built-in defaults, the YAML file, `AEDES_*` environment variables;
`--config`, `--listen` and `--log-level` on the command line win over all. The reference is
[`docker/config.example.yaml`](../docker/config.example.yaml): the main keys are there with their defaults and a comment, and every key can be set from the environment.

- A key `room.max_participants` is the variable `AEDES_ROOM_MAX_PARTICIPANTS`. Lists are comma-separated.
- Every secret also accepts the `_FILE` form (`AEDES_AUTH_SECRET_FILE=/run/secrets/aedes_auth`), for Docker or Kubernetes
  secrets. Setting both forms is an error. Secrets are never written in the YAML file or in the logs.
- `${VAR}` and `${VAR:-default}` are expanded inside string values; `$${` is a literal `${`.
- An unknown key in the file, or an invalid value anywhere, stops the server with the full list of problems; an unknown
  `AEDES_*` variable is logged as a warning and ignored.

Compose passes to the `aedes` container only the variables listed in the `environment:` block of
`docker/docker-compose.yml`. For any other setting (a webhook secret, an OIDC client secret, API keys), write the
non-secret part in a copy of the example file (`docker/config.yaml`, then `AEDES_CONFIG_FILE=./config.yaml` in
`docker/.env`) and pass the secret through an override file, with its value in `docker/.env`. All three files are ignored
by git:

```yaml
# docker/docker-compose.override.yml
services:
  aedes:
    environment:
      AEDES_WEBHOOK_SECRET: ${AEDES_WEBHOOK_SECRET:?set it in docker/.env}
```

```sh
docker compose -f docker/docker-compose.yml -f docker/docker-compose.override.yml up -d
```

(An explicit `-f` list disables the automatic loading of the override file, so name it.)

Room access (open, password, JWT, OpenID Connect, per room patterns), host users, the AI providers and the rate limits are
all in the same file; the example explains each.

The built-in Content-Security-Policy lets the shared video player embed YouTube (`youtube-nocookie.com`) and nothing else. To
embed Vimeo too, add its player host to the frame sources; without it the browser blocks the frame and the player shows a link
to the video instead (the `Permissions-Policy` header lists the same origins for `fullscreen`, so the frame can go fullscreen):

```yaml
http:
  csp:
    extra_frame_src: [https://player.vimeo.com]
```

A whiteboard image that is taken from a URL (not pasted or imported from a file) is shown only when its host is allowed by
`img-src`: add it to `http.csp.extra_img_src`.

## TLS and reverse proxy

Browsers give camera and microphone access only on `https://` pages and on `http://localhost`. For anything but a trial on
your own machine, put a TLS-terminating reverse proxy in front of Aedes. Aedes itself listens on plain HTTP; the
WebSocket (`/ws`) travels through the same proxy as wss.

Three settings must agree with the proxy:

- `AEDES_SERVER_PUBLIC_URL=https://meet.example.com`. It becomes the base of absolute links, the OIDC redirect and the
  allowed origin of WebSocket connections. If it is wrong, the browser connects and the server refuses the origin.
- `AEDES_SERVER_TRUSTED_PROXIES=<proxy address>`. Aedes believes `X-Forwarded-For` and `X-Forwarded-Proto` only from these
  addresses. Without it every client looks like the proxy: one rate-limit bucket for everybody, and secure cookies are not
  recognised as such. With Compose the proxy is not `127.0.0.1` for Aedes: published ports reach the container from the
  gateway of the Docker network. Trust **that one address, as a `/32`**, and make it stable by pinning the subnet of the
  network (below). **Never** list `172.16.0.0/12`, `10.0.0.0/8`, `192.168.0.0/16` or any other range in which clients or
  other workloads live: a client inside the range would look like a proxy (its address is then refused as "degraded" on the
  signaling and login routes and shares one rate-limit bucket), and any container on any bridge could forge
  `X-Forwarded-For` and pick its own address past the per-IP limits and the allow-list.
- `AEDES_BIND`: leave `127.0.0.1` when the proxy runs on the same host; set it to `0.0.0.0` only if the proxy is elsewhere.
  Do not publish port 3000 to the Internet next to the proxy.

Pin the subnet in an override file (ignored by git, like the other override described under Configuration) so that the
gateway address never changes, then trust exactly it. If you already have that override, add the `networks:` block to
the same file next to its `services:` block (both top-level keys coexist); do not replace it:

```yaml
# docker/docker-compose.override.yml
networks:
  default:
    ipam:
      config:
        - subnet: 172.30.250.0/24     # a range that nothing else on the host or the LAN uses
          gateway: 172.30.250.1
```

```sh
# docker/.env
AEDES_SERVER_TRUSTED_PROXIES=172.30.250.1/32
```

Start with `-f docker/docker-compose.yml -f docker/docker-compose.override.yml` (and the desktop override if you use it).
Check it: `docker network inspect <project>_default` shows the subnet and gateway you pinned, and a request through the
proxy appears in `docker compose ... logs aedes` with the client's address as `remote_ip`. Without the trust setting the
same request shows the gateway (`172.30.250.1`) instead. Because everything arriving from the gateway is believed on
`X-Forwarded-For`, keep the port published on the loopback only (`AEDES_BIND=127.0.0.1`, the default) so that nothing but
your proxy can reach it. If you change the subnet of an existing stack, run `down` and `up -d` to recreate the network.

**Caddy** obtains and renews the certificate and upgrades WebSocket connections on its own:

```caddyfile
meet.example.com {
	reverse_proxy 127.0.0.1:3000
}
```

**nginx** needs the WebSocket headers and a long read timeout (the signaling heartbeat is 15 s, so any value above 30 s
works). The `X-Forwarded-For` line overwrites what the client sent instead of appending to it:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    server_name meet.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    http2 on;
    server_name meet.example.com;

    ssl_certificate     /etc/letsencrypt/live/meet.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/meet.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }
}
```

(`http2 on;` needs nginx 1.25.1 or newer; on older versions write `listen 443 ssl http2;`.)

Aedes can also terminate TLS itself (`server.tls.cert_file` and `key_file`); behind a proxy leave that unset. The reverse
proxy handles only the web traffic. **It does not carry media or TURN**: coturn is reached directly, see the next section.

## TURN (coturn) and the firewall

Two participants behind different home or office routers usually connect directly with the help of a STUN lookup; behind
a symmetric NAT or a strict firewall they cannot, and TURN relays their traffic. Without a reachable TURN server some
pairs of participants will see each other's tiles stay black. A deployment for people outside your network needs TURN.

The compose file starts coturn with `use-auth-secret`: Aedes issues, at each join, a username `<expiry>:<peerId>` and a
password derived from `TURN_SECRET`; coturn checks it with the same secret. There is no user database and no static
password. The credentials last `turn.credential_ttl` (12 h by default).

Open these on the host's firewall and in the cloud security group, to the whole Internet:

| Port | Protocol | Purpose |
|---|---|---|
| 443 | TCP | Your reverse proxy (HTTPS and wss) |
| 3478 | UDP and TCP | TURN listener |
| 49152-65535 (`TURN_MIN_PORT`-`TURN_MAX_PORT`) | UDP | TURN relay ports, one per allocation |

You can shrink the relay range in `docker/.env` (an 8-person room in which every pair relays needs 56 allocations; the
bundled coturn configuration caps the whole server at 1200). Whatever range you pick must be open as UDP.

Set in `docker/.env`:

- `AEDES_TURN_HOST=turn.example.com` (or the public IP): the name browsers connect to. It must resolve from the outside.
- `TURN_EXTERNAL_IP=<public IPv4>` when the host does not have its public address on an interface, which is the case on
  most cloud VMs (the address is NATed 1:1). Without it coturn announces the private address and relays fail.
- `TURN_ALLOWED_PEER_IP=<coturn's own private address>` only for an installation on a LAN with no public address. coturn
  refuses relay targets in private ranges (so that TURN cannot be used to reach your internal network); this one address
  is the exception it needs. Leave it empty on a public host.

Leave `docker/coturn/turnserver.conf` alone unless you know why: its `denied-peer-ip` list is a security control, and it is
the third copy of the address policy that Aedes applies to webhooks and to AI provider URLs.

**TLS on TURN (`turns:`)** helps participants whose network blocks everything except TCP/443-like traffic. It needs a
certificate for the TURN host name: mount it read-only into the coturn container, enable the `tls-listening-port`,
`cert` and `pkey` lines described in the comments of `docker/coturn/turnserver.conf` (and remove its `no-tls` line), and add `turns:turn.example.com:5349`
to `turn.turn_urls` in your configuration file.

**Check that relaying works.** Temporarily set `turn.force_relay: true` (`AEDES_TURN_FORCE_RELAY=true` through an
override file), restart, join from two devices on different networks and look at the connection indicator of a tile: the
relayed path is marked in ocher, the direct one in green. Then turn `force_relay` off again. The `/icetest` page lists
the candidates a browser gathers, relay ones included; it requires a logged-in host unless `turn.icetest_public` is true.

To rotate `TURN_SECRET`, change it in `docker/.env` and recreate both services together (`up -d` after the edit does it).
Calls in progress keep working over direct paths; relayed ones need the participants to rejoin.

## Optional services: AI, mail, metrics

Compose has four profiles; nothing starts unless you ask. They only start containers: to use them, copy the example
configuration to `docker/config.yaml`, set `ai.enabled: true`, uncomment the matching providers (their `base_url` already
points at the service names) and set `AEDES_CONFIG_FILE=./config.yaml` in `docker/.env`.

| Profile | Service | Use |
|---|---|---|
| `ollama` | Local LLM runtime | `docker compose -f docker/docker-compose.yml --profile ollama up -d`, then pull a model with `exec ollama ollama pull <model>` |
| `litellm` | OpenAI-compatible router | needs `LITELLM_MASTER_KEY` (starts with `sk-`) in `docker/.env` |
| `speaches` | Whisper API for transcription | download a model once, see the comment in the compose file |
| `mailpit` | Development SMTP sink, web UI on `127.0.0.1:8025` | for `notify.email` while testing |

The AI gateway talks to any OpenAI-compatible endpoint. Provider keys stay on the server (`/api/v1/ai/providers` never
returns them); with `ai.byok.enabled` a user may send their own key, which is used for that single request and never
stored or logged. Outgoing requests to user-supplied addresses are checked against private and internal ranges. The REST
endpoints of the gateway (`/api/v1/ai/*`) and the GIF search proxy (`/api/v1/gif/*`, with `gif.enabled` and a KLIPY key)
accept only the room token of a participant who is in a room (the `apiToken` of `room.joined`). The provider ids `custom`,
`byok` and `other` are reserved (the metric labels of a per-request endpoint and of an unconfigured id): a configuration that uses
one is refused at start-up. A capability that is switched off answers HTTP 503 `ai.capability_disabled`.

Captions through Whisper (the voice is recorded in segments of `segment_seconds` and sent to the server) are offered in a room when
`ai.capabilities.transcribe.enabled` is true and its provider declares `transcribe`; the browser's own speech recognition needs
none of this. A room sealed with a `#clavis` key never uses Whisper, because the audio would reach the server in clear.

Health and metrics: `/healthz` (liveness) and `/readyz` (readiness, also reports a failed configuration reload) are
public. The AI gateway exports `aedes_ai_requests_total`, `aedes_ai_request_duration_seconds`, `aedes_ai_time_to_first_token_seconds`,
`aedes_ai_tokens_total`, `aedes_ai_active_streams`, `aedes_ai_upstream_errors_total`, `aedes_ai_ssrf_blocked_total`,
`aedes_ai_models_cache_total` and `aedes_ai_config_reload_total`; the `provider` label is a configured id, `byok` or `other`.
Prometheus metrics at `/metrics` are off until `observability.metrics.enabled: true`; put them on their own
address with `observability.metrics.listen` and require `observability.metrics.token` unless that address is the loopback.
The container's health check is `aedes healthcheck`, which reads the same configuration and asks `/healthz` on the
loopback: if you set `http.ip_allow`, include `127.0.0.1` and `::1` or the container will be reported unhealthy.

## Webhooks

Aedes can notify an HTTP endpoint when someone joins or leaves a room, a room is created or closed, or a recording starts.
Enable it in the configuration file (the secret through the environment, as described above):

```yaml
webhook:
  enabled: true
  url: https://hooks.example.com/aedes
  events: [join, disconnect]          # also: room.created, room.closed, recording.started
  # secret: provided by AEDES_WEBHOOK_SECRET, at least 16 characters, required when enabled
```

A delivery is a `POST` with a JSON body `{event, event_id, api_version, data}` and these headers:

| Header | Content |
|---|---|
| `X-Aedes-Signature` | `t=<unix seconds>,v1=<hex>`, where `v1` is the hex HMAC-SHA256 of `"<t>." + raw body`, keyed with `webhook.secret` |
| `X-Aedes-Event` | The event name, same as `event` in the body |
| `X-Aedes-Delivery` | The same value as `event_id` in the body, identical on every retry of the same event |

The signature covers the timestamp and the body only. The two other headers are **not signed**: take the event name and the
id from the signed body, treat a header that disagrees with it as an error (the example answers 400), and **deduplicate on
the `event_id` of the signed body**. Keying on the header would let a replay inside the 300-second window pass with a fresh
id.

Verify the signature over the exact bytes received, before parsing the JSON; compare in constant time; reject a timestamp
more than 300 seconds from your clock. A header can carry several `v1=` entries: accept the delivery if any of them matches
any secret you hold.

Rotating `webhook.secret`: Aedes signs with the one secret it is configured with, it does not keep the previous one. So
first make the receiver accept both (the example takes `WEBHOOK_SECRET=<new>,<old>`), then change `webhook.secret` on
Aedes and restart it, then, once deliveries signed with the new secret arrive, remove the old one from the receiver.
Events still waiting in Aedes' memory queue when it restarts are flushed within the shutdown budget or lost.

A 2xx answer completes the delivery. Network errors, `408`, `425`, `429` (honouring `Retry-After` up to one hour) and
`5xx` are retried, up to 6 attempts in total with exponential backoff (1, 4, 16, 64 and 256 s, jittered). Any other `4xx` is
final, a redirect (`3xx`) too (Aedes never follows redirects: configure the final URL), and `410 Gone` additionally stops deliveries to that endpoint until Aedes restarts. Each attempt times out after
5 s. Events wait in a queue of 1000 (the oldest is dropped when it overflows) and are delivered by background workers, so a
slow receiver never delays a room. Delivery is at least once and not strictly ordered.

The webhook URL is checked on every attempt: addresses in private ranges (a receiver on your LAN or in the Docker network)
are refused unless you set `webhook.allow_private_networks: true`; link-local and cloud-metadata addresses are always
refused.

A complete, tested receiver is in [`docs/examples/webhook-receiver`](examples/webhook-receiver/main.go): a standalone Go
module with no dependencies that verifies the signature, enforces the replay window and a body size limit, and logs each
event. Try it against a running Aedes, or with a hand-signed request:

```sh
export WEBHOOK_SECRET=demo-secret-0123456789ab                   # the value of webhook.secret (this one is for the demo only)
go -C docs/examples/webhook-receiver run .                         # listens on 127.0.0.1:8081, path /aedes

# in another shell
BODY='{"event":"join","event_id":"demo-1","api_version":"1","data":{"room_id":"demo","peer_name":"Alice"}}'
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl -i -X POST http://127.0.0.1:8081/aedes -H "X-Aedes-Signature: t=$T,v1=$SIG" -H 'X-Aedes-Event: join' --data-binary "$BODY"
# -> 204. Change one character of BODY, or leave the header out: 401.
```

Payload fields of each event are described in the OpenAPI document served at `/api/v1/docs`.

## Demos through ngrok

For a quick demo from a laptop without opening ports, Aedes can open an [ngrok](https://ngrok.com) tunnel at start-up. This
is a convenience for demos, not a deployment method, and it is **not in the default binary or the image**: it needs a build
with the `ngrok` tag, so that the default build does not carry the ngrok client.

```sh
yarn --cwd frontend install --immutable
yarn --cwd frontend build
go -C backend build -tags ngrok -o bin/aedes ./cmd/server

AEDES_AUTH_SECRET=$(openssl rand -hex 32) \
AEDES_TUNNEL_ENABLED=true \
AEDES_TUNNEL_AUTHTOKEN=<your ngrok authtoken> \
AEDES_SERVER_TRUSTED_PROXIES=127.0.0.1/32 \
./backend/bin/aedes
```

The log prints `public tunnel open` with the address. Things to know:

- Tunnel traffic reaches Aedes from the loopback address. Put `127.0.0.1/32` in `server.trusted_proxies` (as above),
  otherwise every visitor shares one address for rate limits. Never put the loopback in `http.ip_allow` with a tunnel: it
  would admit everyone. The server warns about both at start.
- The tunnel address is **not trusted automatically**. Set `server.public_url` to it, or the WebSocket origin check refuses
  the page. If the address changes at every start, add its domain family to `signaling.allowed_origins` (a leading `*.` is
  accepted, for example `https://*.ngrok-free.app`) and use `server.public_url` for absolute links only.
- The tunnel carries web traffic only. Media is peer to peer and TURN is UDP: participants outside your network still
  need a reachable coturn (see above), or they will connect only when a direct path exists.
- With `server.tls` set, or in a binary built without the tag, `tunnel.enabled` only logs a warning and the server keeps
  serving locally; so does an unreachable ngrok service or a bad token. The authtoken is never logged.

## Legacy environment variables

Besides `config.yaml` and the `AEDES_*` variables, Aedes reads a set of legacy environment variables (`HOST`, `PORT`,
`JWT_KEY`, ...), so that a `.env` file written for an older deployment keeps working while you move its settings into
`config.yaml`. What matters for integrations:

- **Stable contracts**: the REST paths `/api/v1/stats`, `/token`, `/meetings`, `/meeting`, `/join`, `/activeRooms` (with the legacy
  `error` field on failures), the query parameters of `/join`, and the `join` and `disconnect` webhook payload shapes.
- **Defaults**: the signaling transport is a native WebSocket. `/api/v1/token` and `/meetings` are switched off
  by default (`api.disabled: [token, meetings]`). Webhooks are signed (`X-Aedes-Signature`) and need `webhook.secret`; their
  timestamps are ISO 8601 UTC and they carry the fields `event_id`, `api_version`, `room_id`, `peer_id` and `peer_role`.
  Room passwords never appear in any response, and tokens are plain signed JWTs.
- **Refused on purpose**: the well-known public example values for the JWT key and the API key secret, the default host-user
  password, and static TURN credentials. Aedes will not start with them.

### How the environment is read

If the container or process has legacy variables (a `.env` carried over, `HOST`, `PORT`, `JWT_KEY`, ...), Aedes
reads them. The rules, in order:

1. The YAML file wins: a variable is applied only when the key it maps to is **not** set in the configuration file.
2. `AEDES_*` variables are applied after, so they override a migrated value.
3. Each applied variable is logged at `WARN` with the name of the Aedes key it became (never its value); one that is
   ignored or had no effect is logged at `INFO` with the reason.
4. `AEDES_COMPAT_LEGACY_ENV=false` switches the whole mechanism off. Do that once you have moved the settings into
   `config.yaml`: the warnings are a to-do list.

Secrets in the table accept the `_FILE` form (`JWT_KEY_FILE=/run/secrets/jwt`). A variable that is invalid stops the
start-up, like any other invalid setting.

### Mapping by group

| Legacy variables | Aedes setting | Notes |
|---|---|---|
| `HOST`, `PORT` | `server.listen` | Joined as `HOST:PORT`. |
| `TRUST_PROXY` | `server.trusted_proxies` | `true` trusts loopback and the private ranges, with a warning: list the real proxy CIDRs. `false` trusts nobody. A list of IPs or CIDRs is taken as it is. |
| `NODE_ENV`, `TZ` | ignored | Go binary; timestamps are UTC. |
| `LOGS_DEBUG`, `LOGS_JSON` | `log.level` (`debug`), `log.format` (`json` or `text`) | |
| `LOGS_COLORS`, `LOGS_JSON_PRETTY` | ignored | |
| `JWT_KEY` | `auth.secret` | The well-known public example value is refused; the key must be at least 32 bytes. Also read from `JWT_KEY_FILE`. |
| `JWT_EXP` | `auth.jwt.ttl` | Maximum `auth.token.max_ttl` (7 days). |
| `SESSION_SECRET` | ignored | The cookie key is derived from `auth.secret`. |
| `CORS_ORIGIN` | `http.cors.origins` | |
| `CORS_METHODS` | ignored | Methods are fixed per route group. |
| `ALLOWED_EMBED_ORIGINS` | `http.embed.origins` | Also drives the WebSocket origin allow-list. |
| `IP_WHITELIST_ENABLED`, `IP_WHITELIST_ALLOWED` | `http.ip_allow` | Applied only if `IP_WHITELIST_ENABLED` is true. Covers every route. |
| `IP_WHITELIST_ALLOW_UNTRUSTED_PROXY` | ignored, with a warning | Forwarded headers are believed only from `server.trusted_proxies`. |
| `HOST_PROTECTED`, `HOST_USER_AUTH` | `access.host_protected`, `access.user_auth` | |
| `HOST_USERS` | `auth.host_users` | Compact form (`user:password:Name:room1\|room2,...`) or a JSON list. Weak passwords such as `password` are refused. Also read from `HOST_USERS_FILE`. |
| `HOST_MAX_LOGIN_ATTEMPTS`, `HOST_MIN_LOGIN_BLOCK_TIME` | `ratelimit.http.login` (`max` and `burst`, `window` in minutes) | |
| `CREATE_ROOM_TOKEN_RATE_LIMIT_MAX`, `..._WINDOW_MINUTES` | `ratelimit.http.service_tokens` | |
| `PRESENTERS` | `auth.presenters` | Matched against verified identities only. |
| `OIDC_AUTH_REQUIRED`, `OIDC_LOCK_USERNAME`, `OIDC_ALLOW_ROOMS_CREATION_FOR_AUTH_USERS` | `auth.oidc.required`, `auth.oidc.lock_name`, `access.allow_create_for_auth_users` | |
| other `OIDC_*` | `auth.oidc.<name in lower case>` when that key exists | Otherwise a warning names the section to fill in. |
| `STUN_SERVER_ENABLED`, `STUN_SERVER_URL` | `turn.stun_urls` | `false` empties the list. |
| `TURN_SERVER_ENABLED`, `TURN_SERVER_URL` | `turn.turn_urls` | Only when `TURN_SERVER_ENABLED` is true. |
| `TURN_SERVER_USERNAME`, `TURN_SERVER_CREDENTIAL` | refused | Static credentials are an error when TURN is enabled: set `turn.secret` (the coturn `use-auth-secret` value) and Aedes issues expiring credentials. |
| `ROOM_MAX_PARTICIPANTS`, `BREAKOUT_ROOMS_ENABLED`, `LOBBY_ENABLED`, `ROOM_BAN_ENABLED` | `room.max_participants`, `room.breakout.enabled`, `room.lobby_default`, `room.ban_enabled` | |
| `CUSTOM_NOISE_SUPPRESSION_DEFAULT` | `room.noise_suppression_default` | |
| `CUSTOM_NOISE_SUPPRESSION_ENABLED`, `ENABLE_PIP`, `REMOTE_AUDIO_BUTTON_CLICK_ALLOWED`, `REMOTE_VIDEO_BUTTON_CLICK_ALLOWED` | `buttons.settings.noise_suppression`, `buttons.main.pip`, `buttons.remote.audio_click_allowed`, `buttons.remote.video_click_allowed` | |
| `SHOW_ACTIVE_ROOMS` | `api.show_active_rooms` | |
| other `SHOW_*` | not mapped yet | A warning names each one: set the flag under `buttons.<group>.<flag>` in `config.yaml`. |
| `SURVEY_ENABLED`, `SURVEY_URL`, `REDIRECT_ENABLED`, `REDIRECT_URL` | `survey.*`, `redirect.*` | An enabled one needs its URL. |
| `API_KEY_SECRET`, `API_DISABLED` | `api.keys` (a key named `default`), `api.disabled` | The well-known public example key is refused. |
| `WEBHOOK_ENABLED`, `WEBHOOK_URL` | `webhook.enabled`, `webhook.url` | **New**: `webhook.secret` is required as soon as the webhook is enabled. |
| `NGROK_ENABLED`, `NGROK_AUTH_TOKEN` | `tunnel.enabled`, `tunnel.authtoken` | Needs the `ngrok` build, see above. |
| `SLACK_ENABLED`, `SLACK_SIGNING_SECRET` | `integrations.slack.*` | |
| `MATTERMOST_*` | `integrations.mattermost.<name>` | `MATTERMOST_USERNAME` and `MATTERMOST_PASSWORD` are ignored: Aedes uses a token. |
| `CHATGPT_*`, `CHAT_TRANSLATION_*`, `WHISPER_*` | `ai.*` | Become providers `legacy-chatgpt`, `legacy-translation` and `legacy-whisper` of the AI gateway. Skipped entirely when the YAML defines `ai.providers`. The template key `youropenaiapikey` counts as empty. With no `CHATGPT_MODEL` the default is `gpt-4o-mini`, with a warning. Move these to `ai.providers` when you can: it adds local models and several providers. |
| `KLIPY_API_ENABLED`, `KLIPY_API_KEY`, `KLIPY_CONTENT_FILTER` | `gif.enabled`, `gif.klipy_key`, `gif.content_filter` | The key stays on the server. |
| `IP_LOOKUP_ENABLED` | `geoip.enabled` | Needs `geoip.url_template`: no third-party lookup service is built in. |
| `EMAIL_ALERT`, `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_USERNAME`, `EMAIL_PASSWORD`, `EMAIL_FROM`, `EMAIL_SEND_TO` | `notify.email.enabled`, `.smtp.host`, `.smtp.port`, `.smtp.user`, `.smtp.password`, `.smtp.from`, `.to` | |
| `STATS_ENABLED`, `STATS_SCR`, `STATS_ID` | `stats.enabled`, `stats.src`, `stats.website_id` | Umami snippet. |
| `SENTRY_*` | `observability.sentry.<name>` | The server reporter needs the `sentry` build tag. `SENTRY_BROWSER_DSN` (new, `observability.sentry.browser_dsn`) is the public DSN of the web app and needs no build tag: see [the browser telemetry section](#umami-and-sentry-in-the-browser). |
| `BRAND_HTML_INJECTION`, `UI_LANGUAGE`, `UI_TRANSLATION_MODE` | `brand.html.injection`, `brand.default_language`, `brand.translation_fallback` | |
| `APP_*`, `OG_*`, `SITE_*`, `WIDGET_*`, `WHO_ARE_YOU_*`, `SUPPORT_*`, `AUTHOR_*`, `LINKEDIN_URL`, `CONTACT_EMAIL`, `ABOUT_IMAGE_URL`, `COPYRIGHT_TEXT`, `EMAIL_LABEL`, `EMAIL_SUBJECT`, `APPLE_TOUCH_ICON_PATH` | `brand.app`, `brand.og`, `brand.site`, `brand.widget`, `brand.pages.who_are_you`, `brand.about`, ... | Plain text; the server escapes it. Page-text variables ending in `_TITLE`, `_LABEL`, `_DESCRIPTION` or `_HEADING` have no mapping yet: a warning lists each, set the text under `brand.*`. |

### Moving the settings, step by step

1. Start Aedes with the legacy environment and read the log: every `WARN` names a variable and the
   key it was mapped to, every `INFO` one that was ignored.
2. Write those settings in `config.yaml` (use [`docker/config.example.yaml`](../docker/config.example.yaml) as the base),
   then set `AEDES_COMPAT_LEGACY_ENV=false`.
3. Create the secrets Aedes needs besides the legacy variables: `AEDES_AUTH_SECRET`, `TURN_SECRET` (and `webhook.secret` if you use
   webhooks).
4. Point your reverse proxy at Aedes ([TLS and reverse proxy](#tls-and-reverse-proxy)); room URLs `/join/<room>` and the
   query parameters of `/join` are stable.
5. Update webhook receivers: verify `X-Aedes-Signature` (see the example) and accept the extra fields.

Aedes keeps no persistent room state: live meetings are not carried over by a restart or a move.

## Embedding and the support widget

The build ships two scripts for other sites, at stable URLs: `/embed/iframe-api.js` (`AedesIframeApi`, one room in an iframe)
and `/embed/widget.js` (a support launcher). The sites that frame Aedes must be listed in `http.embed.origins`
(`frame-ancestors`), and the embedding page's own CSP needs the Aedes origin in `frame-src`.

The widget reads its defaults from `brand.widget` (a map of strings; the legacy `WIDGET_<KEY>` variables set the same key in
lower case). What the embedding page writes (options object or `data-*` attributes) wins over the brand, key by key. A wrong
value is ignored. Texts are shown as plain text.

| Key | Values (default) | Meaning |
|---|---|---|
| `enabled` | `true`/`false` (`true`) | `false` hides the widget and the `/widget` page. |
| `room_id` | a room id | The support room. The only room whose online status the server reports. |
| `theme` | `dark`, `light`, `auto` (`dark`) | Colours of the launcher and panel (`auto` follows the visitor's system). |
| `state` | `normal`, `minimized`, `closed` (`minimized`) | Initial state: open panel, launcher only, or hidden. |
| `position` | `bottom-right`, `bottom-left`, `top-right`, `top-left` (`bottom-right`) | Corner; several widgets in one corner stack. |
| `draggable` | `true`/`false` (`true`) | The visitor can move it (pointer or arrow keys). |
| `title`, `subtitle` | text | Heading and line under it (default: English "Support", "Talk to us live"). |
| `button_label` | text | Launcher text. |
| `online_text`, `offline_text` | text | Status words (default "Online", "Offline"). |
| `expert_images`, `expert_names` | comma-separated `https` URLs / names (at most 4) | Faces shown in the panel header. |
| `show_minimize`, `show_close`, `show_popup` | `true`/`false` (`true`) | Header buttons. |
| `popup` | `true`/`false` (`false`) | The launcher opens a window on `/widget?aedes_widget=1` instead of the inline panel. |
| `check_status` | `true`/`false` (`false`) | Ask `/isWidgetRoomActive` for `room_id` and show online/offline. |
| `status_interval` | seconds, 10 to 600 (`30`) | Period of that check. |
| `width`, `height` | pixels, 280-640 / 360-900 (`380` / `560`) | Size of the panel. |

Limits to know: the status check and the brand read are requests to the Aedes origin made from the embedding page, so they work
there only if the server answers cross-origin requests for that page (the server answers these two requests, GET `/brand` and
POST `/isWidgetRoomActive`, cross-origin for the sites listed in `http.embed.origins` only; `http.cors.origins` does not apply to
them. An embedding site that is not listed still gets a working widget, without brand defaults and without status). Expert images on the `/widget` page must be allowed by
`http.csp.extra_img_src`; on the embedding page, by that page's own `img-src`.

GET `/brand` also returns `embedOrigins`, the `http.embed.origins` list in canonical form (`scheme://host[:port]`). When a framed
room sends the user to the redirect URL after leaving, it asks the embedding page first and posts that request only to a parent
whose origin is on this list; with no list it uses the origin the browser reports for the parent.

The page `/maker` on your own server builds the embed code for you (a plain iframe, the `AedesIframeApi` script, or the support
widget as a `data-*` tag or an `AedesWidget.create` call). It emits only options the embeds accept and never a peer token.

## Themes and button flags

`themes.default` is `dark`, `light` or the name of a preset; `themes.presets.<name>` maps design tokens of the web app
(`"--accent-primary": "#1d6fa5"`) and `themes.custom` applies to every theme (a brand accent, say). `GET /themes` serves the default
even when you define no preset. The browser checks the contrast of every preset and hides the ones that cannot be read; the
semantic colours (danger, warn), the fonts and the sizes cannot be overridden, and a visitor's own accent wins over the operator's.

The `buttons:` section switches controls off by group and flag (`buttons.<group>.<flag>: false`, snake_case, absent = on). The groups
and flags the web app knows are:

| Group | Flags |
|---|---|
| `main` | `mic`, `cam`, `screen`, `hand`, `swap_camera`, `more`, `leave`, `chat`, `whiteboard`, `editor`, `recording`, `network`, `settings`, `share_room`, `fullscreen`, `pip`, `player`, `captions`, `emoji`, `annotate` |
| `chat` | `emoji`, `gif`, `markdown`, `translate`, `attach`, `export`, `clear`, `private`, `reactions`, `edit_delete`, `share_video` |
| `caption` | `start`, `language`, `position`, `maximize`, `save`, `engine` |
| `settings` | `room`, `recording`, `video`, `audio`, `video_share`, `profile`, `shortcuts`, `connectivity`, `network`, `layout`, `styling`, `room_background`, `languages`, `about`, `noise_suppression`, `virtual_background` |
| `remote` | `audio_click_allowed`, `video_click_allowed`, `stop_screen`, `kick`, `ban`, `player_share`, `geo_request`, `volume` |
| `local` | `mirror`, `privacy`, `hide_me`, `snapshot`, `zoom`, `focus` |
| `whiteboard` | `draw`, `shapes`, `text`, `image`, `undo_redo`, `import`, `export` |
| `ai` | `chat`, `summary`, `broadcast` |

A flag outside this list has no effect: the server logs a WARN at start-up naming it. Some of the listed flags are not yet connected to a
control (see the release notes), so switching them off changes nothing for now.

## App switcher, translation fallback and telemetry

Three optional features of the web app are off until you configure them. None of them contacts a third party before you do.

### App switcher

`brand.app_switcher` adds a menu to the room header (Limen) that opens the other apps of your deployment (a wiki, a status page) in
a new tab. It is an open key/value section, and the web app reads it with this convention:

| Key | Meaning |
|---|---|
| `enabled` | The text `"true"` switches the menu on; anything else, or no key, leaves it off. Quote it in YAML. |
| `url`, `label` | The first app. |
| `<id>_url`, `<id>_label` | More apps; `<id>` is 1 to 16 lowercase letters or digits (`wiki_url`, `wiki_label`). Entries are listed after the plain one, ordered by `<id>`. |

A URL must be plain `http` or `https` without credentials; an entry whose URL is anything else is skipped. A missing or empty
label shows the host, a label is cut at 40 characters, and the menu lists at most 8 apps. The menu is not shown when nothing valid
remains. `GET /brand` returns the section as `appSwitcher`, so write nothing there that is not meant for visitors.

```yaml
brand:
  app_switcher:
    enabled: "true"
    url: https://portal.example.com
    label: Portal
    wiki_url: https://wiki.example.com
    wiki_label: Wiki
```

From the environment, each key is one variable: `AEDES_BRAND_APP_SWITCHER_ENABLED=true`, `AEDES_BRAND_APP_SWITCHER_WIKI_URL=https://wiki.example.com`.

### Google Translate fallback

The web app ships 27 languages. For a visitor whose browser asks for another one, `brand.translation_fallback: google` loads the
Google Translate widget. Only the exact word `google` turns it on (the legacy variable `UI_TRANSLATION_MODE` sets the same key). It
is skipped when the visitor chose a language in the app or with `?lang=`, and when the browser's first language is one the app ships.

The widget is a third-party script that reads the text of the page, and the default Content-Security-Policy blocks it. Open the
policy for its four hosts yourself, in the five directives it uses:

```yaml
brand:
  translation_fallback: google
http:
  csp:
    extra_script_src: [https://translate.google.com, https://translate.googleapis.com, https://translate-pa.googleapis.com, https://www.gstatic.com]
    extra_connect_src: [https://translate.google.com, https://translate.googleapis.com, https://translate-pa.googleapis.com, https://www.gstatic.com]
    extra_style_src: [https://translate.google.com, https://translate.googleapis.com, https://translate-pa.googleapis.com, https://www.gstatic.com]
    extra_frame_src: [https://translate.google.com, https://translate.googleapis.com, https://translate-pa.googleapis.com, https://www.gstatic.com]
    extra_img_src: [https://translate.google.com, https://translate.googleapis.com, https://translate-pa.googleapis.com, https://www.gstatic.com]
```

Without these entries the browser blocks the script and the page stays as it is, in English, with no error shown. The widget never starts on a
room route (`/join`, the prejoin, the room, breakout rooms) and never on `/activeRooms`, which lists room names; if the visitor walks
into one of them while it is running or still loading, it is stopped and the page goes back to its own language. It does run on the other
entry pages (the landing page, `/newcall`, `/login`, `/privacy`, `/about`, `/customizeRoom`, `/icetest`), and a page there can show a room name
that the visitor typed or that is in the address, so Google may see such a name. Tell your users before you switch it on.

### Umami and Sentry in the browser

Neither is on by default, neither is loaded unless the server says so, and a browser that sends Do Not Track or Global Privacy
Control gets neither. They never receive the room key (the `#clavis` fragment), chat text or display names; page views are reduced
to the route template, never a room name.

**Umami** (page views) is the `stats` section: `stats.enabled`, `stats.src` (the script URL, `http` or `https`, no credentials) and
`stats.website_id` (a UUID); the variables are `AEDES_STATS_ENABLED`, `AEDES_STATS_SRC` and `AEDES_STATS_WEBSITE_ID`. While it is on, the
server adds the origin of `stats.src` to `script-src` and `connect-src` of the policy and to nothing else; do not repeat it under
`http.csp`. The web app reads the settings from `GET /stats`.

**Sentry** (errors in the browser) is a second DSN, `observability.sentry.browser_dsn` (`AEDES_OBSERVABILITY_SENTRY_BROWSER_DSN`). It is not
`observability.sentry.dsn`, which belongs to the server and never leaves it:

- Create a separate project for the browser and use its public DSN, `https://<public-key>@<host>/<project-id>`. The server refuses
  `http`, a DSN with a secret key (`key:secret@`), a query or fragment, and the same value as `observability.sentry.dsn`.
- It is independent of `observability.sentry.enabled` and of the `sentry` build tag: a default binary reports browser errors too once
  the DSN is set. Empty (the default) keeps the browser silent.
- `GET /stats` then answers with `sentry: {dsn, environment}` next to the Umami fields (`environment` is `observability.sentry.environment`),
  and the server adds the origin of the DSN to `connect-src` and to nothing else.
- The web app sends one small event per error (error class, code locations of the stack, the route template of the page and two tags)
  with its own minimal reporter, not the Sentry SDK: no user, cookies, request data, messages or breadcrumbs, and at most five events
  per page load.

```yaml
stats:
  enabled: true
  src: https://umami.example.com/script.js
  website_id: 7d9c2a40-1f7e-4c55-9a51-0d2f4b6e8a13
observability:
  sentry:
    environment: production
    browser_dsn: https://0123456789abcdef@o1.ingest.example.com/42
```

## Load testing

To size a host, use the load generator (`backend/cmd/loadgen`, built only with `-tags loadgen`; it never belongs to the production
binary). Its README has the scenarios (`slo` 500 rooms x 6, `soak`, `churn`) and the separate server configuration it needs. Results
and the status of each run are in [`docs/benchmarks`](benchmarks/README.md).

## Upgrades and restarts

Aedes keeps every room (participants, lobby, polls, breakout rooms, whiteboard snapshot, runtime room locks) **in memory
only**. Restarting or replacing the process ends all rooms:

- Plan the restart for a quiet moment and tell people. There is no rolling upgrade across several instances; a second
  instance is a separate Aedes with its own rooms.
- On `SIGTERM` the server stops taking new work (`/readyz` answers 503), closes the rooms and their connections, drains
  HTTP and flushes the pending webhooks, all within `server.shutdown_timeout` (10 s by default; the compose stack waits
  15 s before killing the container). A second signal exits at once.
- Participants' browsers are expected to reconnect on their own. The restarted server does not know their session, so
  each browser joins the room again as a new participant; whatever was held only by the server (a poll in progress, the
  lobby queue, a lock set from the room menu, bans, a running time limit, annotations, the whiteboard) is gone, and roles
  are assigned again as people rejoin. A person who ends up on a "connection closed" screen reloads the page.
- Nothing is stored on disk, so there is nothing to back up or migrate. Keep `docker/.env` and your configuration file.

To upgrade with Compose:

```sh
git fetch --tags && git checkout <new tag>
# read the release notes (CHANGELOG.md) for configuration keys that changed
docker compose -f docker/docker-compose.yml build --pull       # add the desktop override if you use it
docker compose -f docker/docker-compose.yml up -d              # recreates only what changed
docker compose -f docker/docker-compose.yml logs --tail 50 aedes
curl -sf http://127.0.0.1:3000/readyz
```

The new binary validates your configuration at start: a key that was renamed or removed is reported (and stops the
server) rather than ignored, so look at the log before you walk away. Open `/readyz` afterwards, and join a room from two
browsers. If something is wrong, check out the previous tag and run the same commands; nothing on disk has changed.

The browser app is embedded in the binary, so server and client always match; a tab that was open during the upgrade is told
to reload when its protocol version is no longer supported. For a change in the coturn image, `up -d` recreates it too
(allocations in progress are lost, calls reconnect).

## Kubernetes

The manifests in [`deploy/kubernetes/`](../deploy/kubernetes/) are a starting point, not a chart: read the comments at
the top of each file, edit the marked values, then `kubectl apply -f deploy/kubernetes/`. What to know before you do:

- **One replica, strategy `Recreate`.** A room lives in exactly one process and nothing is persisted, so two pods behind a
  Service would split a room between them, and an ingress cannot pin a room to a pod. Do not raise `replicas` and do not
  add an autoscaler. `Recreate` stops the old pod before starting the new one, so an upgrade is one short gap and never
  two live copies; it empties the rooms like any restart (see [Upgrades and restarts](#upgrades-and-restarts)). The pod
  runs non-root with a read-only root filesystem, probes `/healthz` and `/readyz`, and has a 15 s termination grace period
  that must stay above `server.shutdown_timeout`.
- **The image is published for every release.** The release workflow pushes `ghcr.io/e2bradvisory/aedes:<version>`
  (linux/amd64 and linux/arm64) when a version tag is pushed; the manifest points at it, so pin a released version (and
  its digest) in `deployment.yaml`, and add `imagePullSecrets` if the package is private. To run your own build, build
  `docker/Dockerfile` from the repository root, push it to a registry your cluster can pull from and put that reference
  there instead.
- **Secrets are created out of band, in two namespaces.** No Secret is part of the manifests (a placeholder re-applied would
  overwrite the real value). `aedes-secrets` in namespace `aedes` holds `auth-secret` and `turn-secret`; `aedes-turn-secret`
  in namespace `aedes-turn` holds the **same** `turn-secret` for coturn, which never receives the root secret. They are
  mounted as files and read through the `_FILE` form. The commands are at the top of `config.yaml`. Rotating the TURN
  secret means updating both objects and restarting both workloads.
- **`server.trusted_proxies` is the setting that goes wrong.** List only the addresses of the ingress controller's pods
  (their pod CIDR, or narrower), never a range in which clients live; the value in the manifest is only an example (the k3s
  pod network). A controller that runs with `hostNetwork` (common on bare metal) reaches the pod from the **node** address:
  list the node addresses (or the node CIDR, only if no client lives there) instead of the pod CIDR. Behind a LoadBalancer
  or NodePort keep `externalTrafficPolicy: Local` on the controller's Service (or use the PROXY protocol); with `Cluster`
  the node rewrites the source address and every client appears as the node.
- **NetworkPolicy.** `networkpolicy.yaml` admits only the ingress controller's namespace to the pod (edit the namespace
  name to yours), which keeps other workloads from forging `X-Forwarded-For`. It only works on a CNI that enforces
  NetworkPolicy (Calico, Cilium, Antrea, kube-router, the k3s built-in controller; not plain flannel): test it with a pod
  of another namespace, which must be refused. For a `hostNetwork` controller add an `ipBlock` rule for the node CIDR,
  since the namespace selector does not match node addresses. Egress is left open on purpose.
- **coturn** runs as a DaemonSet with `hostNetwork` in its own namespace `aedes-turn` (the one place with the `privileged`
  Pod Security level), on the nodes you label: `kubectl label node <node> aedes/turn=true`. Open 3478/udp, 3478/tcp and the
  relay range on those nodes' firewall; NetworkPolicy does not cover it. Behind a 1:1 NAT label exactly one node and set
  `turn-external-ip` in the `aedes-turn-settings` ConfigMap. Put the name browsers use for coturn in `turn.turn_urls`.

### Helm chart

The same deployment is packaged as a Helm chart in [`deploy/helm/`](../deploy/helm/), published by the release workflow
for every tag as `oci://ghcr.io/e2bradvisory/charts/aedes`, with chart version and `appVersion` equal to the Aedes version
(so the default image is the image of that release). Everything listed above applies unchanged: one replica, secrets created
out of band and mounted as files, `config.server.trusted_proxies` to set, coturn optional (`coturn.enabled`) in its own
namespace.

```sh
kubectl create namespace aedes
kubectl label namespace aedes pod-security.kubernetes.io/enforce=restricted
kubectl -n aedes create secret generic aedes-secrets \
  --from-literal=auth-secret="$(openssl rand -hex 32)" --from-literal=turn-secret="$(openssl rand -hex 32)"
helm install aedes oci://ghcr.io/e2bradvisory/charts/aedes --version <version> -n aedes \
  --set ingress.enabled=true --set ingress.host=meet.example.org \
  --set-json 'config.server.trusted_proxies=["10.42.0.0/16"]'
helm test aedes -n aedes
```

The values (ingress and cert-manager issuer, External Secrets, NetworkPolicy, coturn, the optional secrets of the AI
providers and integrations, any other key of the configuration under `extraConfig`) are described in
[`deploy/helm/README.md`](../deploy/helm/README.md) and `helm show values`.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| The `aedes` container restarts or exits at once | A configuration problem; `docker compose ... logs aedes` lists it. Typical: empty or short `AEDES_AUTH_SECRET`, `TURN_SECRET` shorter than 32 characters (coturn refuses to start), an unknown key in the YAML. |
| Container "unhealthy" while the site works | `http.ip_allow` does not include `127.0.0.1` and `::1`: the health check gets a 403. |
| Camera and microphone are blocked | The page is not on `https://` or `http://localhost`. See [TLS and reverse proxy](#tls-and-reverse-proxy). |
| The page loads but the room never connects, the log says an origin was refused | `server.public_url` (`AEDES_SERVER_PUBLIC_URL`) differs from the address in the browser. |
| Everybody is rate-limited together, or all log lines show the same `remote_ip` | `server.trusted_proxies` does not contain the proxy as Aedes sees it. |
| Two people on different networks cannot see each other, calls work inside one network | TURN: ports closed (3478, relay range), `AEDES_TURN_HOST` not reachable from outside, or `TURN_EXTERNAL_IP` missing on a NATed cloud VM. |
| On Docker Desktop a relay-only test fails | Expected: see the note in `docker/docker-compose.desktop.yml`. Test relays on a Linux host. |
| The webhook receiver gets nothing, the log says `status` failures | The URL answers with a redirect (`301`/`302`, often `http` to `https` or a missing trailing slash): redirects are never followed and count as a permanent failure. Put the final URL in `webhook.url`. |
| The webhook receiver gets nothing | The URL resolves to a private address and `webhook.allow_private_networks` is off; or a previous `410` disabled the endpoint until restart. The log names the host, never the full URL. |
