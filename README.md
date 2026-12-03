# Aedes

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="frontend/public/images/brand/aedes-lockup-dark.svg">
    <img alt="Aedes Emmanuelis" src="frontend/public/images/brand/aedes-lockup-light.svg" height="72">
  </picture>
</p>

_Aedes Emmanuelis_ — videoconferenze self-hosted che viaggiano direttamente tra i browser.

Aedes è una piattaforma di videoconferenza WebRTC per piccoli gruppi. Ogni partecipante invia audio e video direttamente a
tutti gli altri (full mesh, limite pratico da 4 a 8 persone); il server Aedes non tocca mai i flussi media. Si occupa solo
del piano di controllo: signaling, stato delle stanze, autenticazione, credenziali TURN a breve durata e proxy verso servizi
esterni (provider AI, ricerca GIF, webhook). Un unico binario Go serve l'API, il signaling WebSocket e la web app React.

- **Peer to peer.** Media, chat, trasferimento file e documenti collaborativi viaggiano tra i browser. Un relay TURN
  ([coturn](https://github.com/coturn/coturn), incluso nello stack compose) trasporta solo le coppie che non riescono a
  raggiungersi direttamente. Le credenziali sono generate a ogni ingresso e scadono; non esiste alcuna password TURN statica.
- **Stanze con controllo d'accesso.** Stanze aperte, password, token firmati (JWT) o OpenID Connect, combinabili per
  stanza; controlli dell'host, lobby, ban, sondaggi, breakout room, lavagna.
- **Gateway AI (opzionale, disattivato di default).** Qualsiasi endpoint compatibile con OpenAI (Ollama, vLLM, LiteLLM,
  OpenRouter, ...) per l'assistente in stanza, la traduzione, la trascrizione e i riassunti. Le chiavi del server non
  arrivano mai al browser; se lo consenti, gli utenti possono usare una propria chiave.
- **Pensato per il self-hosting.** Un file di configurazione più variabili d'ambiente, un'immagine distroless, uno stack
  compose, metriche Prometheus e webhook firmati.

I contratti esterni stabili sono i path REST sotto `/api/v1`, i parametri di query di `/join` e i payload dei webhook
`join` e `disconnect`. Le variabili d'ambiente legacy sono descritte in
[docs/self-hosting.md](docs/self-hosting.md#legacy-environment-variables).

## Avvio rapido

Servono Docker con Compose v2 (2.24 o successivo per l'override di Docker Desktop) e `openssl`.

```sh
git clone https://github.com/E2BRAdvisory/aedes.git
cd aedes
cp docker/.env.example docker/.env
# metti un valore casuale nuovo in AEDES_AUTH_SECRET e in TURN_SECRET (due valori diversi):
sed -i.bak "s|^AEDES_AUTH_SECRET=.*|AEDES_AUTH_SECRET=$(openssl rand -hex 32)|; s|^TURN_SECRET=.*|TURN_SECRET=$(openssl rand -hex 32)|" docker/.env && rm docker/.env.bak

# Linux
docker compose -f docker/docker-compose.yml up -d --build
# macOS o Windows (Docker Desktop): lì coturn non può usare la rete dell'host
docker compose -f docker/docker-compose.yml -f docker/docker-compose.desktop.yml up -d --build

curl -sf http://127.0.0.1:3000/readyz
```

Apri `http://localhost:3000` e crea una stanza. I browser consentono fotocamera e microfono solo su `http://localhost` e su
`https://`: per usare Aedes da altre macchine serve TLS davanti al server, come spiega
[la guida al self-hosting](docs/self-hosting.md) insieme alle porte di coturn, al reverse proxy (Caddy o nginx), agli
aggiornamenti e al processo di rilascio.

Il server si rifiuta di partire con un segreto mancante, troppo corto o lasciato al valore segnaposto, e stampa tutti i
problemi trovati in una volta sola.

## Documentazione (in inglese)

| | |
|---|---|
| [Guida al self-hosting](docs/self-hosting.md) | Avvio rapido in dettaglio, TURN e firewall, TLS e reverse proxy, demo con ngrok, webhook, variabili d'ambiente legacy, aggiornamenti |
| [Riferimento della configurazione](docker/config.example.yaml) | Le chiavi principali di `config.yaml`, commentate, con i default; ogni chiave si può impostare dall'ambiente come `AEDES_<SECTION>_<KEY>` |
| [Esempio di ricevitore webhook](docs/examples/webhook-receiver/main.go) | Un piccolo programma Go che verifica l'header `X-Aedes-Signature` |
| [Checklist di rilascio](docs/release-checklist.md) | Cosa deve valere prima di pubblicare un tag di versione |
| [Checklist di sicurezza](docs/security-checklist.md) | Ogni requisito di sicurezza e il test che lo dimostra |
| `/api/v1/docs` su un server avviato | L'API REST (OpenAPI), servita dal binario stesso |

## Sviluppo

Toolchain: Go (vedi `backend/go.mod`), Node 24 con Yarn 4 tramite Corepack. Se sulla tua macchina `yarn` risolve Yarn 1
(nessuna cache di Corepack), esegui prima `corepack install -g yarn@4.18.1`.

```sh
yarn --cwd frontend install --immutable
yarn --cwd frontend build            # bundle -> frontend/dist, copiato nella directory di embed di Go
go -C backend test -race ./...
go -C backend run ./cmd/server --config ./internal/config/testdata/dev.yaml     # http://localhost:3000
```

Il server parte anche senza bundle compilato (in quel caso serve una pagina segnaposto), quindi il lavoro sul backend non
richiede Node.

## Licenza e modifiche

Aedes è rilasciato con [licenza MIT](LICENSE). Le modifiche per versione sono nel [changelog](CHANGELOG.md).
