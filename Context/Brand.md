## 1. Simbolo, palette e varianti del marchio

Il simbolo (*Aedes Emmanuelis*) è una **casa**: un **tetto** vermiglio a due falde, sotto il quale una **A** a timpano con la sua controforma sta tra **due pilastri**. Sull'A corrono un **asse verticale** e una **traversa** che portano tre nodi (in alto e alle due estremità) e un **nodo centrale bianco** nel punto d'incontro: i peer collegati in P2P. L'apice dell'A sfiora il colmo del tetto (circa 3 unità di distanza, mai sovrapposto). Sostituisce il vecchio sigillo Æ, che non si usa più da nessuna parte. Non ci sono altri elementi: niente cono di camera, niente cornice-schermo, niente triangolo «play», niente oculo.

Si disegna su una griglia `128 × 128`; l'inchiostro occupa `x 6.5–121.5`, `y 7–114.5`. Tetto: tratto `11` con spigolo a punta (`M10 54 L64 14 L118 54`). Pilastri: `11 × 56`, `rx 1.5`, a `x 20` e `x 97`. A: `M64 24 L94 114 H77 L71 96 H57 L51 114 H34 Z` più la controforma `M64 58 L68.5 82 H59.5 Z` (even-odd). Asse `M64 32 V100` e traversa `M42 82 H86`, tratto `3.2` a estremità tonde; nodi `r 3.6` (in alto) e `r 4.2` (estremità), nodo centrale `r 5.2` bianco con anello `2.4`.

Master: `frontend/public/images/brand/aedes-symbol.svg`.

### Palette di marca

| Nome | Hex | Uso nel simbolo e nell'UI |
| :- | :- | :- |
| Deep Forest Teal | `#004B44` | A e pilastro sinistro sul chiaro, tile delle icone, linee sullo scuro, `accent-primary` del tema chiaro |
| Vibrant Vermilion | `#F04E23` | tetto (sempre), asse, traversa e nodi sul chiaro. **Accento di marca, mai uno stato** |
| Carbon Charcoal | `#1E2022` | pilastro destro sul chiaro, `text-primary` del tema chiaro |
| Soft Sage Mist | `#DCE8E6` | pilastri sullo scuro, `bg-surface` del tema chiaro, filetti |
| Pure White | `#FFFFFF` | A sullo scuro, nodo centrale |

La palette è in `tokens.css` come costanti `--brand-teal`, `--brand-vermilion`, `--brand-charcoal`, `--brand-sage`, `--brand-white` (uguali nei due temi). I token d'interfaccia (sezione 3) ne sono derivati.

Il foglio porta anche un claim e quattro pilastri: **non** sono adottati. I testi di Aedes restano quelli attuali (videoconferenza P2P: titolo *Aedes Emmanuelis*, descrizione *Ephemeral peer-to-peer WebRTC rooms.*).

### Varianti (file in `frontend/public/images/brand/` salvo dove indicato)

| Variante | File | Colori | Quando |
| :- | :- | :- | :- |
| **Su fondo chiaro** (master) | `aedes-symbol.svg` | tetto, asse, traversa e nodi Vermilion; A e pilastro sinistro teal; pilastro destro charcoal; nodo centrale bianco con anello Vermilion | documenti, pagine chiare, README chiaro, tema chiaro |
| **Su fondo scuro / teal** | `aedes-symbol-dark.svg` | tetto Vermilion; A bianca, pilastri sage; asse, traversa e nodi teal; nodo centrale bianco con anello teal | tema scuro (senza tile), README scuro, og-image |
| **Su tile teal** | `aedes-symbol-tile.svg` | la variante scura su quadrato arrotondato `#004B44` (`rx 28` su 128) | icona dell'app, avatar del brand |
| **Outline «Icon / Favicon»** | `aedes-symbol-outline.svg` | solo contorni (`2.4`, `currentColor`, default teal), come «Icon / Favicon» del foglio | stampa a linea, documentazione; da 32 px |
| Monocromatica piena | `aedes-symbol-mono.svg` | `currentColor`; asse e traversa sono tagli dell'A | un solo colore, timbri, filigrane |
| Micro-favicon, ≤ 24 px | `aedes-micro.svg` | tetto, A e pilastri, come il master | tab, tray; vedi sotto |
| Mask icon (Safari) | `mask-icon.svg` | una sola forma nera su trasparente | pinned tab |
| Lockup orizzontale | `aedes-lockup-light.svg`, `aedes-lockup-dark.svg` | simbolo + wordmark + firma | intestazioni, colophon |
| Favicon | `frontend/public/favicon.svg` | tile teal `32 × 32`, `rx 7`, micro-simbolo della variante scura | si legge su chrome chiaro e scuro: niente `prefers-color-scheme` |

**Micro-favicon (≤ 24 px).** Sotto i 24 px asse, traversa e nodi si perdono: la variante Micro li toglie e tiene **tetto + A + pilastri** con spessori maggiorati (tetto `16` invece di `11`, pilastri `15` invece di `11`, piedi dell'A `22` invece di `17`; in rapporto all'altezza del simbolo almeno +30%). Un test verifica che resti più spessa del master.

I file SVG e il manifest sono **generati**: `frontend/scripts/brand-assets.mjs` (funzioni pure, nessun I/O) li produce e `node frontend/scripts/gen-brand-assets.mjs` li scrive insieme ai raster (Chromium di Playwright; `--check` verifica senza scrivere). Non si modificano a mano: `frontend/tools/brandAssets.test.ts` confronta i file committati con l'output del generatore, e lo stesso test verifica che `src/ui/BrandMark.tsx` disegni la stessa geometria.

### Set di icone (`frontend/public/`)

| File | Dimensione | Note |
| :- | :- | :- |
| `favicon.svg` | `32 × 32` vettoriale | primo `<link rel="icon">` |
| `favicon.ico` | 16, 32, 48 | voci PNG; `sizes="48x48"` per non battere l'SVG in Chrome |
| `favicon-16.png`, `favicon-32.png` | 16, 32 | micro-simbolo su tile |
| `favicon-48.png` | 48 | simbolo pieno su tile |
| `apple-touch-icon.png` | 180 | quadrato pieno senza angoli, simbolo al 72% della larghezza |
| `icon-192.png`, `icon-512.png` | 192, 512 | tile con angoli (`rx 22%`), `purpose: any` |
| `icon-maskable-512.png` | 512 | pieno, simbolo dentro il cerchio centrale all'80% (safe zone W3C), `purpose: maskable` |
| `site.webmanifest` | | `name`/`short_name` Aedes, `theme_color` `#004B44`, `background_color` = `--bg-canvas` scuro (`#0E1615`) |
| `og-image.png` | `1200 × 630` | lockup (variante per fondi scuri), descrizione attuale di Aedes, filetto Vermilion; render da HTML con Inter e Cormorant reali |

Il server inietta `apple-touch-icon` e `og:image` (`brand.site.apple_touch_icon_path`, `brand.og.image`): senza configurazione valgono `/apple-touch-icon.png` e `/og-image.png` (assoluto dietro `server.public_url`); una chiave presente e vuota li spegne.

### Regole di utilizzo e scala

- **Area di rispetto:** intorno al simbolo un margine libero minimo pari a `0.25 ×` l'altezza del simbolo.
- **Dimensioni minime:** master e varianti piene da `32 px` di altezza; sotto i `24 px` (tab, favicon, tray) si usa la variante Micro; lockup non sotto i `120 px` di larghezza.
- **Colore:** il Vermilion è accento di marca. Non segnala mai un errore, un muto o un'uscita (è il compito della Terracotta) né una connessione (Verde Ossidiana, Ocra). Il simbolo non si ricolora fuori dalle varianti sopra, non si ruota, non si ombra, non si sovrappone a immagini senza un tile.
- **Lockup:** simbolo + wordmark *Aedes* (Inter 600, `-0.03em`) + firma *AEDES EMMANUELIS* (Cormorant Garamond 600, spaziatura `0.26em`, sul chiaro in Deep Forest Teal, sullo scuro in `#7FC9BE`). Gli SVG del lockup portano testo vivo con lo stack dei font di marca: dove i font mancano si ripiega su sans/serif di sistema; per un'immagine fedele usare l'og-image.
- **Sigillo Æ:** ritirato. Non compare in UI, avatar, banner o documenti.

## 2. Anteprima social (`og-image.png`, `1200 × 630`)

Formato per GitHub Social Preview, card OpenGraph e intestazioni: sfondo `#0E1615` con nastri a bande (sage e Vermilion a bassa opacità) e un lavaggio Deep Forest Teal in basso a destra, lockup a sinistra con la variante per fondi scuri del simbolo (tetto vermiglio, A e pilastri chiari), filetto Vermilion e descrizione di Aedes. Niente claim: solo il testo attuale. Si rigenera con `gen-brand-assets.mjs`.

## 3. Design System (*Architectura UI*)

Il sistema di design di Aedes traduce l'identità in regole d'interfaccia: niente ombre pesanti, gerarchia affidata a contrasti di superficie e filetti *hairline* da `1px`, massimo spazio ai flussi video e indicatori crittografici sempre leggibili. Dark-first, `[data-theme="light"]` per il chiaro.

### A. Design Tokens (`tokens.css`)

I valori sono quelli di `frontend/public/tokens.css` (un test li tiene uguali alle tabelle di `themeTokens.ts` e del widget). Il tema scuro deriva dal Deep Forest Teal portato a «foresta notturna»; il chiaro dal Soft Sage Mist e dal Carbon Charcoal.

```css
:root {
  /* Palette di marca (costanti) */
  --brand-teal: #004B44;  --brand-vermilion: #F04E23;  --brand-charcoal: #1E2022;
  --brand-sage: #DCE8E6;  --brand-white: #FFFFFF;

  /* Superfici (dark-first) */
  --bg-canvas:        #0E1615; /* Foresta Notturna - sfondo stanza */
  --bg-surface:       #18211F; /* pannelli, card, tile video */
  --bg-surface-hover: #232F2D; /* controlli interattivi hover */
  --bg-overlay:       rgba(14, 22, 21, 0.82);

  /* Bordi (hairline, Soft Sage Mist) */
  --border-subtle:    rgba(220, 232, 230, 0.08);
  --border-strong:    rgba(220, 232, 230, 0.16);
  --border-active:    #3DB8A5;

  /* Testo */
  --text-primary:     #E8F0EE;
  --text-secondary:   #A9BBB8;
  --text-muted:       #8A9D9A;

  /* Accenti semantici (significato fisso) */
  --accent-primary:   #3DB8A5; /* Verde Ossidiana - P2P diretto, stato attivo */
  --accent-primary-bg:rgba(61, 184, 165, 0.14);
  --accent-danger:    #E8707A; /* Terracotta - muto, uscita stanza, errore */
  --accent-danger-bg: rgba(232, 112, 122, 0.16);
  --accent-warn:      #D99B52; /* Ocra - connessione via TURN relay, solo quella */

  /* Font, raggi, misure */
  --font-display:     'Cormorant Garamond', Georgia, serif;
  --font-sans:        'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
  --font-mono:        'JetBrains Mono', ui-monospace, monospace;
  --radius-sm: 6px;  --radius-md: 12px;  --radius-lg: 16px;  --radius-pill: 9999px;
  --dock-height: 64px;  --header-height: 56px;
}

[data-theme="light"] {
  --bg-canvas:        #F3F7F6;
  --bg-surface:       #DCE8E6; /* Soft Sage Mist */
  --bg-surface-hover: #CDDBD8;
  --bg-overlay:       rgba(243, 247, 246, 0.88);
  --border-subtle:    rgba(30, 32, 34, 0.10);
  --border-strong:    rgba(30, 32, 34, 0.20);
  --border-active:    #004B44;
  --text-primary:     #1E2022; /* Carbon Charcoal */
  --text-secondary:   #46514F;
  --text-muted:       #4F5C59;
  --accent-primary:   #004B44; /* Deep Forest Teal */
  --accent-primary-bg:rgba(0, 75, 68, 0.10);
  --accent-danger:    #A8303A;
  --accent-danger-bg: rgba(168, 48, 58, 0.12);
  --accent-warn:      #7F5209;
}
```

**Semantica dei colori (fissa).** Verde Ossidiana `--accent-primary` = P2P diretto / attivo; Ocra `--accent-warn` = relay TURN, e nient'altro; Terracotta `--accent-danger` = muto, uscita, errore. Il Vermilion di marca non è uno stato e vive solo nel simbolo e negli ornamenti. La Terracotta è rosata (tinta ~355°) per distinguersi dal Vermilion (CIE76 almeno 35 in entrambi i temi, verificato da `tokens.test.ts`).

**Contrasto (WCAG 2.2 AA).** Ogni token di testo (`text-*`, `accent-primary`, `accent-danger`, `accent-warn`) supera 4.5:1 su `bg-canvas`, `bg-surface` e `bg-surface-hover` in entrambi i temi, e `bg-canvas` è un'etichetta leggibile sul riempimento `accent-primary`/`accent-danger` (tema chiaro 9.3:1 e 6.2:1, scuro 7.5:1 e 6.1:1). Il vecchio `--text-muted` (3.0–3.8:1) e le Terracotta/Ocra non ridefinite nel tema chiaro sono corretti.

### B. Tipografia funzionale

| Ruolo | Font | Dimensione / Peso | Utilizzo |
| :- | :- | :- | :- |
| Manifesto / Colophon | *Cormorant Garamond* | 14px–28px / 500–600 | Sottotitolo *Aedes Emmanuelis*, titoli della schermata *Limen*. |
| UI & Controlli | *Inter* | 13px–16px / 400–600 | Etichette pulsanti, nomi partecipanti, messaggi chat. |
| Telemetria & Chiavi | *JetBrains Mono* | 11px–13px / 500 | Slug stanza (ae-84c2-91f0), fingerprint chiave #clavis, RTT/bitrate (18 ms · 2.4 Mbps). |

## 4. Architettura UI della Stanza Video

L'interfaccia della chiamata è organizzata in quattro zone modulari che riprendono il lessico di progetto:

```text
+-------------------------------------------------------------------------+
| [▲] Aedes   |  ae-84c2-91f0 [Copia]  |  ● P2P Direct (14ms) · E2EE      |  <- Limen Header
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
   - Sinistra: simbolo di marca (`28 × 28`, componente `BrandMark`, segue il tema) + wordmark Aedes; il simbolo si nasconde sulle intestazioni strette.
   - Centro: Pillola con ID stanza in `JetBrains Mono` e pulsante *one-click copy* dell'URL completo (incluso il frammento `#clavis` per la chiave simmetrica lato client).
   - Destra: Indicatore di stato del percorso ICE:
   - Verde Ossidiana (`--accent-primary`, #3DB8A5 in scuro): *P2P Direct* (connessione `host` o `srflx` diretta senza media relay).
   - Ocra (`--accent-warn`, #D99B52 in scuro): *Relayed* (passaggio via TURN per NAT simmetrici).
2. **Spatium Grid** (Griglia Video Adattiva):
   - Ogni tile video utilizza `--bg-surface` (`#18211F` in scuro), `border-radius: var(--radius-lg)`(`16px`) e `border: 1px solid var(--border-subtle)`.
   - Active Speaker: quando il livello audio WebRTC supera la soglia di parlato, il bordo del tile transita fluidamente a `1.5px solid var(--accent-primary)` senza ridimensionare il layout.
   - Avatar Fallback (Cam spenta): visualizza il simbolo di marca in filigrana (`opacity: 0.1`) al centro del tile, con le iniziali del partecipante in un cerchio opaco sopra.
3. **Instrumenta Dock** (Barra Flottante):
   - Posizionata in basso al centro con `backdrop-filter: blur(12px)`, sfondo `--bg-overlay` e bordo `--border-strong`.
   - Stato Attivo / Disattivo: i controlli attivi usano superficie neutra `--bg-surface-hover`; lo stato *Muto* o *Cam off* attiva `--accent-danger-bg` con icona in Terracotta (`--accent-danger`, #E8707A in scuro). La condivisione schermo attiva si illumina in Verde Ossidiana.
4. **Tabularium Drawer** (Chat & Trasferimento File P2P):
   - Pannello laterale a scomparsa (`width: 340px`, separato da `border-left: 1px solid var(--border-subtle)`).
   - Integra una dropzone per inviare file di qualsiasi dimensione direttamente tramite WebRTC DataChannels (chunked streaming), mostrando una barra di avanzamento sottile (`2px`) in Verde Ossidiana e la velocità istantanea in `MB/s`.
5. **Landing**: il simbolo (`8rem`) sopra il titolo display *Aedes* (Cormorant Garamond); i pulsanti primari sono Verde Ossidiana, mai Vermilion (il Vermilion è solo colore di marca, mai uno stato).
