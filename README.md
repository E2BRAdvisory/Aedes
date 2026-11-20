# Aedes

_Aedes Emmanuelis_ — self-hosted video meetings that run between the browsers.

Aedes is a WebRTC video conferencing platform for small groups. Every participant sends audio and video directly to every
other one (a full mesh, practical limit 4 to 8 people); the Aedes server never touches the media. It does the control
plane only: signaling, room state, authentication, short-lived TURN credentials and a proxy to external services (AI
providers, GIF search, webhooks). One Go binary serves the API, the WebSocket signaling and the React web app.

- **Peer to peer.** Media, chat, file transfer and collaborative documents travel between browsers. A TURN relay
  ([coturn](https://github.com/coturn/coturn), included in the compose stack) carries only the pairs that cannot reach
  each other directly. Credentials are generated per join and expire; there is no static TURN password anywhere.
- **Rooms with access control.** Open rooms, passwords, signed tokens (JWT) or OpenID Connect, composable per room;
  host controls, lobby, bans, polls, breakout rooms, whiteboard.
- **AI gateway (optional, off by default).** Any OpenAI-compatible endpoint (Ollama, vLLM, LiteLLM, OpenRouter, ...) for
  the in-room assistant, translation, transcription and summaries. Server keys never reach the browser; users may bring
  their own key if you allow it.
- **Self-hosting first.** One configuration file plus environment variables, a distroless image, a compose stack,
  Prometheus metrics and signed webhooks.

Aedes is a clean-room reimplementation: it shares the external contracts of MiroTalk P2P (REST paths under `/api/v1`,
the query parameters of `/join`, the `join` and `disconnect` webhook payloads) and none of its code, styles, texts or assets.
If you are moving from MiroTalk, read [the migration guide](docs/self-hosting.md#migrating-from-mirotalk-p2p).

## Quick start

You need Docker with Compose v2 (2.24 or newer for the Docker Desktop override) and `openssl`.

```sh
git clone https://github.com/E2BRAdvisory/aedes.git
cd aedes
cp docker/.env.example docker/.env
# put a fresh random value in AEDES_AUTH_SECRET and in TURN_SECRET (two different ones):
sed -i.bak "s|^AEDES_AUTH_SECRET=.*|AEDES_AUTH_SECRET=$(openssl rand -hex 32)|; s|^TURN_SECRET=.*|TURN_SECRET=$(openssl rand -hex 32)|" docker/.env && rm docker/.env.bak

# Linux
docker compose -f docker/docker-compose.yml up -d --build
# macOS or Windows (Docker Desktop): coturn cannot use host networking there
docker compose -f docker/docker-compose.yml -f docker/docker-compose.desktop.yml up -d --build
# until the signaling endpoint is wired (see "Not yet available" in CHANGELOG.md) the stack starts and serves the app,
# the REST API and TURN, but joining a room does not work yet

curl -sf http://127.0.0.1:3000/readyz
```

Open `http://localhost:3000` and create a room. Browsers allow camera and microphone on `http://localhost` and on
`https://` only: to use Aedes from other machines you need TLS in front of it, which
[the self-hosting guide](docs/self-hosting.md) walks through together with the coturn ports, the reverse proxy
(Caddy or nginx), upgrades and the release process.

The server refuses to start with a missing, short or placeholder secret and prints every problem it finds at once.

## Documentation

| | |
|---|---|
| [Self-hosting guide](docs/self-hosting.md) | Quick start in depth, TURN and firewall, TLS and reverse proxy, ngrok demos, webhooks, MiroTalk migration, upgrades |
| [Configuration reference](docker/config.example.yaml) | The main keys of `config.yaml`, annotated, with defaults; any key can be set from the environment as `AEDES_<SECTION>_<KEY>` |
| [Webhook receiver example](docs/examples/webhook-receiver/main.go) | A small Go program that verifies the `X-Aedes-Signature` header |
| [Release checklist](docs/release-checklist.md) | What must hold before a version tag is published |
| [Security checklist](docs/security-checklist.md) | Each security requirement and the test that proves it |
| `/api/v1/docs` on a running server | The REST API (OpenAPI), served by the binary itself |

## Develop

Toolchain: Go (see `backend/go.mod`), Node 24 with Yarn 4 through Corepack. If `yarn` resolves to Yarn 1 on your machine
(no Corepack cache), run `corepack install -g yarn@4.18.1` first.

```sh
yarn --cwd frontend install --immutable
yarn --cwd frontend build            # bundle -> frontend/dist, copied into the Go embed directory
go -C backend test -race ./...
go -C backend run ./cmd/server --config ./internal/config/testdata/dev.yaml     # http://localhost:3000
```

The server starts without a built bundle too (it then serves a placeholder page), so backend work does not need Node.

## In breve (italiano)

Aedes è una piattaforma di videoconferenza WebRTC full-mesh, self-hosted: il server gestisce solo signaling, stanze,
autenticazione e credenziali TURN, mai i flussi media. L'avvio rapido è sopra; la guida all'installazione, alla
migrazione da MiroTalk e agli aggiornamenti è in [docs/self-hosting.md](docs/self-hosting.md) (in inglese).

## License and changes

Aedes is released under the [MIT license](LICENSE). Changes by version are in the [changelog](CHANGELOG.md).
