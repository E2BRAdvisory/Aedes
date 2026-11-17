## 1. Analisi del Codebase `miroslavpejic85/mirotalk`

`miroslavpejic85/mirotalk` (MiroTalk P2P) è una piattaforma open-source (licenza AGPLv3) di videoconferenza e collaborazione real-time self-hosted basata su architettura **WebRTC Full-Mesh Peer-to-Peer**.

A differenza della variante *MiroTalk SFU* (che usa `mediasoup` per instradare i flussi media sul server), MiroTalk P2P utilizza il server esclusivamente per **signaling, coordinamento delle stanze, autenticazione e proxy verso servizi esterni**, mentre i flussi audio, video e dati applicativi viaggiano direttamente tra i browser dei partecipanti (con fallback su server TURN/Coturn in presenza di NAT simmetrici o firewall restrittivi).

### Anatomia della Repository e Stack Attuale

Il progetto originale è costruito su uno stack JavaScript monolitico senza build-step moderno sul frontend:

- **Backend (`app/src/`):** Node.js con **Express**, **Socket.IO** per il signaling bidirezionale, `httpolyglot` per gestire HTTP/HTTPS sullo stesso porta/processo, e configurazione centralizzata tramite `.env` + `app/src/config.js`. Il punto di ingresso principale (`app/src/server.js`) gestisce in un unico file di grandi dimensioni sia le rotte REST/webhook sia l'intero albero di eventi Socket.IO e lo stato in-memory delle stanze.

- **Frontend (`public/`):** Vanilla JavaScript (ES6+), HTML5 e CSS3 puro (circa 72% JS, 14% HTML, 13% CSS). L'intera logica client (gestione DOM, `RTCPeerConnection`, DataChannel, whiteboard, chat, impostazioni) risiede in script globali (es. `client.js`) con manipolazione imperativa del DOM.

- **Topologia Media e Dati:**

  - **Full-Mesh Media:** In una stanza con N partecipanti, ogni client apre N - 1 connessioni `RTCPeerConnection`. Questo garantisce latenza minima e qualità fino a 8K @ 60fps senza costi di transcodifica server, ma limita la scalabilità pratica a 4–8 partecipanti attivi per stanza a causa del carico di upload/decoding sui client.

  - **RTCDataChannel:** Utilizzato per il trasferimento file P2P cifrato DTLS, la sincronizzazione dell'editor collaborativo e i tratti della lavagna condivisa.

### Mappa Completa delle Funzionalità Originali

| Dominio | Funzionalità | Meccanismo Implementativo Originale |
| :- | :- | :- |
| **Audio / Video** | Streaming fino a 8K @ 60fps, Screen Sharing, Picture-in-Picture (PiP) | `navigator.mediaDevices.getUserMedia` / `getDisplayMedia` + rinegoziazione SDP via Socket.IO |
| **Effetti Video & Audio** | Virtual Background (Blur / Immagine custom), AI Noise Suppression | MediaPipe Tasks Vision (WASM + WebGL2 + Canvas capture a 720p/15fps) e Web Audio API |
| **Comunicazione** | Chat pubblica e privata, Markdown, Emoji picker, ricerca GIF (KLIPY), export chat | Eventi Socket.IO con rendering client-side e sanitizzazione HTML |
| **Collaborazione** | Whiteboard interattiva, Shared P2P Editor, File Sharing P2P, Live Polls | Canvas HTML5 + eventi Socket.IO / `RTCDataChannel` (chunking binario con backpressure per file) |
| **Gestione Stanze** | Breakout Rooms (sub-stanze, timer, broadcast, richiamo), Lobby/Waiting Room | Partizionamento logico delle room Socket.IO lato server + timer sincronizzati |
| **Registrazione & Voice** | Registrazione locale (schermo + cam + audio), Live Captions & Comandi Vocali | `MediaRecorder` API (WebM/MP4) e Web Speech API (`SpeechRecognition`) |
| **AI Assistant** | Integrazione ChatGPT | Endpoint backend `/chatgpt` che inoltra prompt alle API OpenAI con chiave statica |
| **Sicurezza & Controllo** | Host protection, Password stanza, OIDC Login, credenziali JWT, ban/kick/mute | Middleware Express + validazione token al momento del `join` Socket.IO |
| **Ecosistema & API** | REST API (creazione meeting/token), Webhooks, Slack/Mattermost, Iframe/Widget | Rotte Express `/api/v1/*`, chiamate HTTP outbound su eventi stanza, query params URL per embed |

### Criticità dell'Architettura Originale (Motivazioni della Riscrittura)

1. **Accoppiamento Stretto (Tight Coupling):** Stato delle stanze, logica di business, signaling e rendering UI sono fortemente intrecciati in file monolitici.

2. **Overhead e Lock-in di Socket.IO:** Socket.IO introduce framing proprietario, polling fallback non necessari nei browser moderni e complessità nella tipizzazione dei messaggi rispetto a WebSocket nativi RFC 6455 con envelope JSON/Protobuf tipizzato.

3. **Manipolazione Imperativa del DOM:** L'assenza di uno state manager reattivo rende fragile la sincronizzazione tra stato WebRTC (tracce mute/unmute, peer disconnessi, breakout rooms) e interfaccia utente.

4. **AI Hardcoded su OpenAI:** L'integrazione ChatGPT non supporta endpoint locali (Ollama, vLLM), router multi-modello (LiteLLM, OpenRouter) né configurazioni granulari per provider/modello.

## 2. Architettura Target: Backend in Golang e Frontend in React.js

La riscrittura mantiene invariata l'efficienza della topologia **WebRTC Full-Mesh + DataChannels** per i media (preservando la natura lightweight e zero-media-server di MiroTalk P2P), sostituendo l'intero control plane con un **singolo binario Go ad alte prestazioni** e una **SPA React + TypeScript modulare**.

### Struttura del Monorepo Proposto

```text
mirotalk-go-react/
├── backend/                          # Modulo Go (go 1.23+)
│   ├── cmd/server/main.go            # Entrypoint, graceful shutdown, embed static frontend
│   ├── internal/
│   │   ├── config/                   # Viper/envconfig: YAML + ENV + hot-reload AI providers
│   │   ├── auth/                     # JWT, OIDC (coreos/go-oidc), Room Password, Host Guard
│   │   ├── room/                     # Domain model: Room, Peer, BreakoutRoom, Poll, Lobby
│   │   │   ├── manager.go            # Registry concorrente (sync.RWMutex) + lifecycle
│   │   │   └── hub.go                # Event loop per singola stanza (goroutine dedicata)
│   │   ├── signaling/                # WebSocket nativo (coder/websocket) + protocollo tipizzato
│   │   ├── turn/                     # Generatore credenziali effimere TURN HMAC-SHA1 (RFC 5766)
│   │   ├── ai/                       # Gateway OpenAI-compatibile (multi-provider + SSE stream)
│   │   ├── webhook/                  # Dispatcher asincrono con retry esponenziale + Slack/Mattermost
│   │   └── api/                      # REST API v1 (chi/v5) + OpenAPI/Swagger + middleware rate-limit
│   └── go.mod
├── frontend/                         # SPA React 19 + TypeScript + esBuild
│   ├── src/
│   │   ├── core/
│   │   │   ├── signaling/            # Client WebSocket con auto-reconnect & ack queue
│   │   │   ├── webrtc/               # PeerManager, MeshController, DataChannelMux, StatsMonitor
│   │   │   └── media/                # MediaPipe VirtualBg, WebAudio NoiseFilter, MediaRecorder
│   │   ├── store/                    # Zustand slices (roomStore, mediaStore, chatStore, aiStore)
│   │   ├── features/
│   │   │   ├── prejoin/              # Lobby, device check, preview effetti video/audio
│   │   │   ├── stage/                # Griglia adattiva, Speaker view, PiP, controlli call
│   │   │   ├── collaboration/        # Whiteboard (Canvas/Fabric), SharedEditor (Yjs/TipTap), FileTransfer
│   │   │   ├── breakout/             # Gestione sub-stanze, countdown, broadcast host
│   │   │   ├── polls/                # Creazione e voto sondaggi real-time
│   │   │   ├── captions/             # Web Speech API + traduzione + invio al summarizer AI
│   │   │   └── ai-assistant/         # Pannello AI, selettore provider/modello, meeting notes AI
│   │   └── embed/                    # Modalità Iframe & Floating Widget SDK (postMessage API)
│   └── package.json
└── docker/
    ├── Dockerfile                    # Multi-stage: Node (build React) -> Go (build) -> Distroless
    └── docker-compose.yml            # App Go+React + Coturn + (opzionale) Ollama/LiteLLM
```

### Progettazione Dettagliata del Backend Golang

1. **Concorrenza e Isolamento delle Stanze (`internal/room/hub.go`):**

   - Ogni stanza attiva è gestita da una **goroutine dedicata (`RoomHub`)** che riceve comandi su un channel tipizzato (`chan Command`). Questo elimina race condition su stato stanza, partecipanti, lobby, sondaggi e breakout rooms senza lock nidificati.

   - Un `RoomManager` globale mantiene la mappa `map[string]*RoomHub` protetta da `sync.RWMutex` e avvia un reaper goroutine per chiudere stanze inattive.

2. **Protocollo di Signaling WebSocket (`internal/signaling/`):**

   - Utilizza `[github.com/coder/websocket](https://github.com/coder/websocket)` (ex `nhooyr/websocket`) al posto di Socket.IO.

   - Ogni messaggio segue un envelope JSON rigoroso:

     ```json
     {
       "id": "uuid-v4",
       "type": "webrtc.offer | webrtc.answer | webrtc.ice | room.join | chat.send | poll.vote | breakout.move | ...",
       "roomId": "progetto-alpha",
       "targetPeerId": "peer-xyz",
       "payload": { ... },
       "timestamp": 1794825600
     }
     ```

   - Implementa heartbeat ping/pong a livello WebSocket (15s) per rilevare disconnessioni improvvise e notificare immediatamente `peer.left` agli altri nodi della mesh.

3. **Sicurezza, Auth e Credenziali TURN Dinamiche:**

   - **Auth:** Middleware composable che supporta modalità `open`, `password` (bcrypt), `jwt` (HS256/RS256) e `oidc` (`coreos/go-oidc` per SSO aziendale).

   - **TURN Ephemeral Credentials (`internal/turn/`):** Genera al momento del `room.join` username temporanei (`timestamp:peerId`) e password firmate HMAC-SHA1 compatibili con `coturn` (`use-auth-secret`), evitando di esporre segreti statici nel frontend.

4. **Deployment Single-Binary:**

   - Tramite `//go:embed`, il bundle statico di React compilato viene incorporato direttamente nel binario Go, mantenendo la semplicità di deploy "zero-dipendenze" tipica di MiroTalk.

### Progettazione Dettagliata del Frontend React.js

1. **WebRTC Mesh Engine (`src/core/webrtc/PeerManager.ts`):**

   - Classe TypeScript disaccoppiata da React (collegata allo store Zustand tramite eventi) che gestisce la mappa `Map<PeerId, RTCPeerConnection>`.

   - **Perfect Negotiation Pattern:** Implementa il pattern standard W3C (*polite* vs *impolite* peer basato sul confronto lessicografico dei `peerId`) per eliminare collisioni SDP (*glare*) durante rinegoziazioni simultanee (es. attivazione simultanea di screen sharing e webcam).

   - **DataChannel Multiplexing:** Apre due canali per ogni peer:

     - `reliable-collab` (ordered): delta whiteboard, operazioni Yjs/CRDT dell'editor condiviso, metadati file.

     - `file-transfer` (binary `ArrayBuffer`): trasferimento file a chunk da 64 KB con controllo di `bufferedAmountLowThreshold` per saturare la banda senza esaurire la RAM del browser.

2. **Pipeline Media Client-Side (`src/core/media/`):**

   - **Virtual Background:** Worker dedicato con `@mediapipe/tasks-vision` + `OffscreenCanvas` (fallback su canvas standard) che sostituisce la `MediaStreamTrack` tramite `RTCRtpSender.replaceTrack()` senza interrompere la connessione WebRTC.

   - **Noise Suppression:** Grafo `AudioContext` con `AudioWorklet` (RNNoise WASM o filtri passa-banda/compressor) applicato prima dell'invio al peer.

   - **Recording:** `MediaRecorder` con compositing su Canvas (opzionale per registrare la griglia intera) o stream singolo, con download progressivo su `Blob` / File System Access API.

### Matrice di Parità Funzionale Completa

| Funzionalità | Implementazione Go + React | Note Tecniche |
| :- | :- | :- |
| **Video/Audio 8K\@60fps + Screen Share** | `PeerManager` + `replaceTrack` + constraints dinamici simulcast/bitrate | Nessun transcoding server; rinegoziazione Perfect Negotiation |
| **Chat (Markdown, Emoji, GIF, Privata)** | `chatStore` + `react-markdown` + `rehype-sanitize` + proxy GIF backend | Proxy backend per API GIF per nascondere API key |
| **Collaborative Whiteboard** | Canvas 2D/WebGL + sincronizzazione delta su `RTCDataChannel` + snapshot su Go Hub | Stato iniziale sincronizzato dal Go Hub ai nuovi arrivati |
| **Shared P2P Editor** | **TipTap + Yjs** sincronizzato via `y-webrtc` / DataChannel custom | Collaborazione conflict-free (CRDT) senza persistenza obbligatoria |
| **File Sharing P2P** | Chunking binario su `RTCDataChannel` + progress bar per peer | Cifratura end-to-end nativa DTLS |
| **Live Polls** | Comandi `poll.create` / `poll.vote` validati dal `RoomHub` Go | Garanzia atomica "un voto per peer" lato server |
| **Breakout Rooms** | Sub-hub isolati in Go con timer sincronizzato e broadcast host | Migrazione trasparente dei `PeerConnection` tra main e sub-room |
| **Live Captions & Voice Commands** | Web Speech API + parser comandi locali ("mute", "raise hand", "leave") | Trascrizione inviabile opzionalmente al servizio AI |
| **API REST, Webhooks, Slack/Mattermost, Embed** | Router `chi` (`/api/v1/*`) + worker queue webhook + `/embed` route React | Compatibilità completa con payload webhook esistenti |

## 3. Sostituzione di ChatGPT con Gateway API OpenAI-Compatibile

L'integrazione hardcoded con OpenAI viene sostituita da un **AI Gateway Multi-Provider OpenAI-Compatibile**gestito dal backend Go. Questo consente di collegare contemporaneamente endpoint locali (**Ollama**, **vLLM**, **LM Studio**, **LocalAI**), proxy centralizzati (**LiteLLM**, **OmniRoute**) e provider cloud (**OpenAI**, **OpenRouter**, **Groq**, **Together**, **Mistral**) usando lo standard `/v1/chat/completions` e `/v1/models`.

### Configurazione Backend (`config.yaml` e Variabili d'Ambiente)

```yaml
ai:
  enabled: true
  default_provider: "local-ollama"
  allow_user_custom_providers: true   # Permette agli utenti nella UI di configurare il proprio endpoint/chiave
  request_timeout_seconds: 60
  max_context_messages: 20

  providers:
    - id: "local-ollama"
      name: "Ollama Locale"
      base_url: "http://127.0.0.1:11434/v1"
      api_key: "ollama"
      default_model: "qwen2.5:14b"
      models: ["qwen2.5:14b", "llama3.3:70b", "gemma2:9b"]
      system_prompt: "Sei un assistente tecnico integrato in una videoconferenza. Rispondi in modo conciso e strutturato."
      extra_headers: {}

    - id: "litellm-gateway"
      name: "LiteLLM / Corporate Router"
      base_url: "https://llm-proxy.internal.local/v1"
      api_key: "${LITELLM_API_KEY}"
      default_model: "gpt-4o-mini"
      models: [] # Se vuoto, il backend interroga GET {base_url}/models dinamicamente
      system_prompt: "Sei un assistente per meeting aziendali."
      extra_headers:
        X-Source-App: "mirotalk-go"

    - id: "openrouter"
      name: "OpenRouter Cloud"
      base_url: "https://openrouter.ai/api/v1"
      api_key: "${OPENROUTER_API_KEY}"
      default_model: "anthropic/claude-3.5-sonnet"
      models: ["anthropic/claude-3.5-sonnet", "openai/gpt-4o", "google/gemini-2.0-flash-001"]
      extra_headers:
        HTTP-Referer: "https://meet.example.com"
        X-Title: "MiroTalk Go"
```

### Architettura del Modulo `backend/internal/ai/`

1. **Client HTTP Universale OpenAI-Compatibile (`client.go`):**

   - Costruisce richieste `POST {base_url}/chat/completions` con header `Authorization: Bearer {api_key}` + eventuali `extra_headers`.

   - Supporta **Server-Sent Events (`stream: true`)**: legge i chunk `data: {...}` dall'upstream e li ritrasmette in real-time al frontend React tramite SSE (`text/event-stream`) o frame WebSocket `ai.chunk`, eliminando la latenza percepita nelle risposte lunghe.

   - Implementa `GET /api/v1/ai/providers/{id}/models` che effettua `GET {base_url}/models` con caching in-memory (TTL 5 minuti) per popolare automaticamente i dropdown dei modelli nella UI.

2. **Sicurezza e Modalità BYOK (Bring Your Own Key):**

   - Le `api_key` configurate sul server non vengono **mai** inviate al browser (l'endpoint `GET /api/v1/ai/providers` restituisce solo `id`, `name`, `default_model`, `models`, `has_server_key: true`).

   - Se `allow_user_custom_providers: true`, il client React può salvare in `localStorage` una configurazione personalizzata (`baseUrl`, `apiKey`, `model`, `temperature`, `systemPrompt`) e inviarla per-richiesta al backend Go, che agisce da proxy stateless senza loggare la chiave.

3. **Funzionalità AI Native del Meeting:**

   - **Assistente in Chat (`@ai`):** Invocabile direttamente dalla chat di stanza (con opzione di risposta privata o condivisa a tutti i partecipanti).

   - **Meeting Summarizer & Action Items:** Endpoint `POST /api/v1/ai/summarize` che riceve il buffer delle *Live Captions* accumulato durante la call ed estrae in Markdown strutturato: *Sintesi esecutiva*, *Decisioni prese* e *Action Items con responsabili*.

### Interfaccia React (`src/features/ai-assistant/AISettingsModal.tsx`)

La UI sostituisce il semplice campo "OpenAI API Key" con un pannello completo suddiviso in:

- **Selettore Provider & Modello:** Dropdown dei provider configurati sul server + tab *"Endpoint Custom (OpenAI-Compatible)"* con preset rapidi (Ollama, LM Studio, LiteLLM, OpenRouter, OpenAI).

- **Parametri Generazione:** Slider per `Temperature` (0.0 – 2.0), `Max Tokens`, `System Prompt` personalizzabile per il meeting corrente.

- **Pulsante "Test Connection & Fetch Models":** Esegue una chiamata di verifica al backend Go, mostra la latenza (ms) e carica la lista reale dei modelli disponibili sull'endpoint.

