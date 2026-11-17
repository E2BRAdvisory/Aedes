## 1. Anatomia Geometrica e Varianti del Marchio

Il pittogramma è costruito su un modulo quadrato `120 × 120` con margine interno di sicurezza pari a `28px`(rapporto \~`1:4.2`) e terminali circolari che ancorano otticamente le estremità aperte.

### Regole di Utilizzo e Scala

- Area di rispetto (Clear Space): intorno al marchio va mantenuto un margine libero minimo pari all'altezza del braccio centrale della E (`0.25 × altezza totale`).

- Soglia di riduzione: sotto i `24px` di altezza (tab browser, favicon, tray icon) si adotta la variante Micro-Favicon con spessori maggiorati (`+45%`) per evitare la perdita di definizione sub-pixel.

- Lockup Orizzontale: abbina il sigillo Æ al logotipo *Aedes* (Sans-serif tecnico) e alla firma *AEDES EMMANUELIS*(Serif lapidario spaziato).

### Lockup Orizzontale Ufficiale (`aedes-lockup-dark.svg`)

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 120" width="420" height="120" fill="none">
  <title>Aedes Emmanuelis - Horizontal Lockup</title>
  <rect x="4" y="10" width="100" height="100" rx="20" fill="#1C2026" stroke="#F2EFE9" stroke-opacity="0.12" stroke-width="1.5"/>
  <g transform="translate(4, 10) scale(0.8333)">
    <line x1="60" y1="28" x2="60" y2="92" stroke="#F2EFE9" stroke-width="5.2" stroke-linecap="round"/>
    <path d="M60 28L28 92" stroke="#F2EFE9" stroke-width="5.2" stroke-linecap="round"/>
    <line x1="44" y1="60" x2="60" y2="60" stroke="#F2EFE9" stroke-width="5.2" stroke-linecap="round"/>
    <line x1="60" y1="28" x2="86" y2="28" stroke="#F2EFE9" stroke-width="5.2" stroke-linecap="round"/>
    <line x1="60" y1="60" x2="80" y2="60" stroke="#389882" stroke-width="5.2" stroke-linecap="round"/>
    <line x1="60" y1="92" x2="86" y2="92" stroke="#F2EFE9" stroke-width="5.2" stroke-linecap="round"/>
    <circle cx="88" cy="28" r="4.8" fill="#F2EFE9"/>
    <circle cx="82" cy="60" r="5.2" fill="#389882"/>
    <circle cx="88" cy="92" r="4.8" fill="#F2EFE9"/>
  </g>
<text x="126" y="67" fill="#F2EFE9" font-family="'Inter', -apple-system, BlinkMacSystemFont, sans-serif" font-size="46" font-weight="600" letter-spacing="-0.03em">Aedes</text>
<text x="128" y="92" fill="#A39E93" font-family="'Cormorant Garamond', Georgia, serif" font-size="13.5" font-weight="600" letter-spacing="0.26em">AEDES EMMANUELIS</text>
</svg>

### Variante Micro-Favicon (`favicon.svg` — `32 × 32`)

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32" fill="none">
  <rect width="32" height="32" rx="7" fill="#121417"/>
  <line x1="16" y1="7" x2="16" y2="25" stroke="#F2EFE9" stroke-width="2.3" stroke-linecap="round"/>
  <path d="M16 7L7.5 25" stroke="#F2EFE9" stroke-width="2.3" stroke-linecap="round"/>
  <line x1="11.5" y1="16" x2="16" y2="16" stroke="#F2EFE9" stroke-width="2.3" stroke-linecap="round"/>
  <line x1="16" y1="7" x2="23.5" y2="7" stroke="#F2EFE9" stroke-width="2.3" stroke-linecap="round"/>
  <line x1="16" y1="16" x2="21.5" y2="16" stroke="#389882" stroke-width="2.3" stroke-linecap="round"/>
  <line x1="16" y1="25" x2="23.5" y2="25" stroke="#F2EFE9" stroke-width="2.3" stroke-linecap="round"/>
  <circle cx="24" cy="7" r="1.6" fill="#F2EFE9"/>
  <circle cx="22.5" cy="16" r="1.8" fill="#389882"/>
  <circle cx="24" cy="25" r="1.6" fill="#F2EFE9"/>
</svg>

## 2. Banner Ufficiale (`1280 × 640` SVG)

Progettato nel formato standard `2:1` (`1280 × 640 px`) per GitHub Social Preview, intestazione del `README.md`e card OpenGraph (og:image). Combina una griglia architettonica di fondo a basso contrasto con il sigillo Æ e le specifiche tecniche chiave del protocollo P2P.

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 640" width="1280" height="640" fill="none">
  <title>Aedes Emmanuelis - P2P WebRTC Banner</title>
  <defs>
    <pattern id="arch-grid" width="40" height="40" patternUnits="userSpaceOnUse">
      <path d="M 40 0 L 0 0 0 40" fill="none" stroke="#F2EFE9" stroke-opacity="0.035" stroke-width="1"/>
    </pattern>
    <radialGradient id="emerald-glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#389882" stop-opacity="0.16"/>
      <stop offset="100%" stop-color="#121417" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <!-- Sfondo Ardesia Profonda + Griglia Architettonica -->
  <rect width="1280" height="640" fill="#121417"/>
  <rect width="1280" height="640" fill="url(#arch-grid)"/>
  <circle cx="240" cy="320" r="240" fill="url(#emerald-glow)"/>
  <!-- Cornice Perimetrale Hairline -->
  <rect x="32" y="32" width="1216" height="576" rx="16" stroke="#F2EFE9" stroke-opacity="0.1" stroke-width="1.5"/>
  <!-- Sigillo Monogramma AE (Sinistra) -->
  <g transform="translate(120, 200) scale(2)">
    <rect width="120" height="120" rx="24" fill="#1C2026" stroke="#F2EFE9" stroke-opacity="0.14" stroke-width="1"/>
    <line x1="60" y1="28" x2="60" y2="92" stroke="#F2EFE9" stroke-width="5" stroke-linecap="round"/>
    <path d="M60 28L28 92" stroke="#F2EFE9" stroke-width="5" stroke-linecap="round"/>
    <line x1="44" y1="60" x2="60" y2="60" stroke="#F2EFE9" stroke-width="5" stroke-linecap="round"/>
    <line x1="60" y1="28" x2="86" y2="28" stroke="#F2EFE9" stroke-width="5" stroke-linecap="round"/>
    <line x1="60" y1="60" x2="80" y2="60" stroke="#389882" stroke-width="5" stroke-linecap="round"/>
    <line x1="60" y1="92" x2="86" y2="92" stroke="#F2EFE9" stroke-width="5" stroke-linecap="round"/>
    <circle cx="88" cy="28" r="4.5" fill="#F2EFE9"/>
    <circle cx="82" cy="60" r="5" fill="#389882"/>
    <circle cx="88" cy="92" r="4.5" fill="#F2EFE9"/>
  </g>
  <!-- Divisore Verticale -->
  <line x1="408" y1="184" x2="408" y2="456" stroke="#F2EFE9" stroke-opacity="0.12" stroke-width="1.5"/>
  <!-- Blocco Tipografico -->
<text x="456" y="216" fill="#389882" font-family="'Cormorant Garamond', Georgia, serif" font-size="16" font-weight="600" letter-spacing="0.28em">AEDES EMMANUELIS</text>
<text x="452" y="304" fill="#F2EFE9" font-family="'Inter', -apple-system, BlinkMacSystemFont, sans-serif" font-size="92" font-weight="600" letter-spacing="-0.035em">Aedes</text>
<text x="456" y="354" fill="#D6D1C7" font-family="'Cormorant Garamond', Georgia, serif" font-style="italic" font-size="26">Sine intermedio, praesentia directa.</text>
<text x="456" y="392" fill="#9A958C" font-family="'Inter', -apple-system, BlinkMacSystemFont, sans-serif" font-size="18" font-weight="400">Ephemeral peer-to-peer WebRTC rooms. Zero accounts, direct encrypted presence.</text>
  <!-- Badge Tecnici -->
  <g font-family="'JetBrains Mono', monospace" font-size="12" font-weight="500" letter-spacing="0.06em">
    <rect x="456" y="424" width="136" height="32" rx="6" fill="#1C2026" stroke="#F2EFE9" stroke-opacity="0.14"/>
    <text x="524" y="444" text-anchor="middle" fill="#F2EFE9">WEBRTC MESH</text>
    <rect x="604" y="424" width="156" height="32" rx="6" fill="#1C2026" stroke="#389882" stroke-opacity="0.45"/>
    <text x="682" y="444" text-anchor="middle" fill="#389882">DTLS · SRTP E2EE</text>
    <rect x="772" y="424" width="164" height="32" rx="6" fill="#1C2026" stroke="#F2EFE9" stroke-opacity="0.14"/>
    <text x="854" y="444" text-anchor="middle" fill="#F2EFE9">P2P FILE STREAM</text>
    <rect x="948" y="424" width="136" height="32" rx="6" fill="#1C2026" stroke="#F2EFE9" stroke-opacity="0.14"/>
    <text x="1016" y="444" text-anchor="middle" fill="#F2EFE9">SELF-HOSTED</text>
  </g>
</svg>

## 3. Design System (*Architectura UI*)

Il sistema di design di Aedes traduce il rigore della Proposta 3 in regole d'interfaccia: niente ombre pesanti, gerarchia affidata a contrasti di superficie minerali e filetti *hairline* da `1px`, massimo spazio ai flussi video e indicatori crittografici sempre leggibili.

### A. Design Tokens (`tokens.css`)
-------------------------------

```css
:root {
  /* === Superfici (Dark-First: Ardesia & Pietra Lavica) === */
  --bg-canvas:        #121417; /* Ardesia Profonda - sfondo stanza */
  --bg-surface:       #1C2026; /* Pietra Lavica - pannelli, card, tile video */
  --bg-surface-hover: #242931; /* Basalto - controlli interattivi hover */
  --bg-overlay:       rgba(18, 20, 23, 0.82);

  /* === Bordi Architettonici (Hairline) === */
  --border-subtle:    rgba(242, 239, 233, 0.08);
  --border-strong:    rgba(242, 239, 233, 0.16);
  --border-active:    #389882;

  /* === Tipografia & Gerarchia Testuale === */
  --text-primary:     #F2EFE9; /* Travertino Caldo */
  --text-secondary:   #A39E93; /* Calce Spenta */
  --text-muted:       #6E6A61;

  /* === Accenti Semantici === */
  --accent-primary:   #389882; /* Verde Ossidiana - connessione P2P diretta */
  --accent-primary-bg:rgba(56, 152, 130, 0.14);
  --accent-danger:    #C86D51; /* Terracotta - muto, uscita stanza, errore */
  --accent-danger-bg: rgba(200, 109, 81, 0.16);
  --accent-warn:      #D99B52; /* Ocra - connessione via TURN relay */

  /* === Font Families === */
  --font-display:     'Cormorant Garamond', Georgia, serif;
  --font-sans:        'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
  --font-mono:        'JetBrains Mono', ui-monospace, monospace;

  /* === Spaziature & Raggi === */
  --radius-sm:        6px;
  --radius-md:        12px;
  --radius-lg:        16px;
  --radius-pill:      9999px;
  --dock-height:      64px;
  --header-height:    56px;
}

[data-theme="light"] {
  --bg-canvas:        #F2EFE9; /* Travertino Caldo */
  --bg-surface:       #E7E3DA;
  --bg-surface-hover: #DCD7CC;
  --bg-overlay:       rgba(242, 239, 233, 0.88);
  --border-subtle:    rgba(18, 20, 23, 0.10);
  --border-strong:    rgba(18, 20, 23, 0.20);
  --border-active:    #2E7D6B;
  --text-primary:     #121417;
  --text-secondary:   #524F49;
  --text-muted:       #7D7970;
  --accent-primary:   #2E7D6B;
  --accent-primary-bg:rgba(46, 125, 107, 0.12);
}
```

### B. Tipografia Funzionale

| Ruolo | Font | Dimensione / Peso | Utilizzo |
| :- | :- | :- | :- |
| Manifesto / Colophon | *Cormorant Garamond* | 14px–28px / 500–600 | Sottotitolo *Aedes Emmanuelis*, titoli della schermata *Limen*. |
| UI & Controlli | *Inter* | 13px–16px / 400–600 | Etichette pulsanti, nomi partecipanti, messaggi chat. |
| Telemetria & Chiavi | *JetBrains Mono* | 11px–13px / 500 | Slug stanza (ae-84c2-91f0), fingerprint chiave #clavis, RTT/bitrate (18 ms · 2.4 Mbps). |

## 4. Architettura UI della Stanza Video

L'interfaccia della chiamata è organizzata in quattro zone modulari che riprendono il lessico di progetto:

```text
+-------------------------------------------------------------------------+
| [Æ] Aedes   |  ae-84c2-91f0 [Copia]  |  ● P2P Direct (14ms) · E2EE      |  <- Limen Header
+-------------------------------------------------------------------------+
|                                                      |                  |
|  +-----------------------+  +---------------------+  |  Tabularium      |
|  |                       |  |                     |  |  (Drawer opz.)   |
|  |   Peer Locale         |  |   Peer Remoto       |  |                  |
|  |   [Roby]              |  |   [Marco] ◉         |  |  • Chat E2EE     |
|  |                       |  |                     |  |  • File Drop P2P |
|  +-----------------------+  +---------------------+  |    [arch.pdf 82%]|
|                                                      |                  |
|              ( [Mic] [Cam] [Screen] [File] | [Esci] ) <- Instrumenta    |
+-------------------------------------------------------------------------+

```

### Specifiche dei Componenti Core

1. Limen Header (--header-height: 56px):
   - Sinistra: Monogramma Æ (`28 × 28`) + wordmark Aedes.
   - Centro: Pillola con ID stanza in `JetBrains Mono` e pulsante *one-click copy* dell'URL completo (incluso il frammento `#clavis` per la chiave simmetrica lato client).
   - Destra: Indicatore di stato del percorso ICE:
   - Verde Ossidiana (#389882): *P2P Direct* (connessione `host` o `srflx` diretta senza media relay).
   - Ocra (#D99B52): *Relayed* (passaggio via TURN per NAT simmetrici).
2. **Spatium Grid** (Griglia Video Adattiva):
   - Ogni tile video utilizza `--bg-surface` (`#1C2026`), `border-radius: var(--radius-lg)`(`16px`) e `border: 1px solid var(--border-subtle)`.
   - Active Speaker: quando il livello audio WebRTC supera la soglia di parlato, il bordo del tile transita fluidamente a `1.5px solid var(--accent-primary)` senza ridimensionare il layout.
   - Avatar Fallback (Cam spenta): visualizza il Monogramma Æ in filigrana (`opacity: 0.18`) al centro del tile con le iniziali del partecipante.
3. **Instrumenta Dock** (Barra Flottante):
   - Posizionata in basso al centro con `backdrop-filter: blur(12px)`, sfondo `--bg-overlay` e bordo `--border-strong`.
   - Stato Attivo / Disattivo: i controlli attivi usano superficie neutra `--bg-surface-hover`; lo stato *Muto* o *Cam off* attiva `--accent-danger-bg` con icona in Terracotta (`#C86D51`). La condivisione schermo attiva si illumina in Verde Ossidiana.
4. **Tabularium Drawer** (Chat & Trasferimento File P2P):
   - Pannello laterale a scomparsa (`width: 340px`, separato da `border-left: 1px solid var(--border-subtle)`).
   - Integra una dropzone per inviare file di qualsiasi dimensione direttamente tramite WebRTC DataChannels (chunked streaming), mostrando una barra di avanzamento sottile (`2px`) in Verde Ossidiana e la velocità istantanea in `MB/s`.