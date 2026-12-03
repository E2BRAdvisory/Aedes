# Changelog

All notable changes to Aedes are recorded here, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions are plain `MAJOR.MINOR.PATCH` tags. Each release also
carries the upgrade note of [the self-hosting guide](docs/self-hosting.md#upgrades-and-restarts): Aedes keeps room state in
memory, so installing a release restarts the server and ends running meetings.

## [Unreleased]

### Changed
- Configuration: the switch of the legacy environment variables is now `AEDES_COMPAT_LEGACY_ENV` (`false` turns the mapping off; the default is on).
  The previous name of the switch is no longer read, so a deployment that set it must use the new name. Wording of the related warnings,
  documentation and test fixtures no longer names a product; the mapping itself, the `/join` parameters and the webhook payloads are unchanged.
- Configuration: the well-known public example values of the JWT key and the API key secret are still refused at start-up (they match the
  `default_secret` placeholder rule).

## [1.18.0] - 2026-12-03

This release closes Phase 6 (and with it milestone M3): the web app gains the invite QR code, an app switcher, landing-page effects,
emoji in the display name, an optional Google Translate fallback and opt-in browser telemetry, the server can hand the browser a public
Sentry DSN, and the exit checks fixed the last rough edges. The signaling protocol did not change.

### Added
- Web app, invite QR code: the share menu draws the invite link as a QR code, generated in the browser (a lazy chunk; no request to a
  third party). The room key (`#clavis`) exists only in the pixels of the canvas, and only after the explicit "Show QR code with the room
  key" item; it is never written to the DOM, a request or a log. The code is also on `/customizeRoom`. `qrcode-generator` is a new
  dependency (`jsqr`, dev only, reads the code back in the tests). With `main.share_room` off the whole share menu, QR included, is
  hidden (P6-T12).
- Web app, app switcher: a menu fed by `brand.app_switcher` (`enabled`, `url`, `label`, `<id>_url`, `<id>_label`; `http` and `https`
  only, at most 8 entries) in the Limen header and on the landing page. Links open with `noopener,noreferrer` (P6-T12).
- Web app, landing page: spotlight, cursor light and seasonal snow in a lazy chunk. They stay off with `prefers-reduced-motion`, on
  mobile and touch devices and on low-power ones (`saveData`, 2 cores or fewer, 2 GB or less). Snow is off by default and the switch
  is offered in December and January only (P6-T12).
- Web app, prejoin: an emoji picker for the display name (it reuses the chat picker, lazy); the name limit counts code points
  (P6-T12).
- Web app, translation fallback: the Google Translate widget starts only when `brand.translation_fallback` is `google` and the browser
  language is not one of the 27 shipped ones; the script is not even created otherwise, and a blocked script raises no error. It is
  never mounted on a room route (`/join`, `/join/<room>`: prejoin, room, breakouts) nor on `/activeRooms`, and the room surfaces (video
  grid, chat drawer, log, message bodies, composer, name field) carry `translate="no"`. The CSP needs the four hosts of
  `http.csp.extra_*` ([self-hosting guide](docs/self-hosting.md#app-switcher-translation-fallback-and-telemetry)) (P6-T12).
- Web app, telemetry, opt-in: Umami (from `GET /stats`) and a Sentry-compatible error reporter (lazy). Both respect Do Not Track and
  Global Privacy Control, automatic page tracking is off and only route templates are sent, and errors carry the class and code
  locations, scrubbed (the message is cut out of the stack text before parsing). Tests prove that `#clavis`, chat text, names and room
  names never leave the browser. Nothing is loaded until the operator configures it (P6-T12).
- Server: `observability.sentry.browser_dsn` (`AEDES_OBSERVABILITY_SENTRY_BROWSER_DSN`, and the legacy `SENTRY_BROWSER_DSN` with the
  legacy environment variables) is the public DSN of the web app, separate from `observability.sentry.dsn`. It must be `https`, carry a
  public key only (no secret key, query or fragment), have a numeric project id, differ from the server DSN, and an error never echoes
  the value. `GET /stats` then answers `sentry: {dsn, environment}` (additive; without the key it is still `{"enabled": false}`).
  The CSP `connect-src` opens for the origin of that DSN only while the key is set. The server DSN is never exposed (P6-T12).
- Build: `THIRD_PARTY_NOTICES.txt` in the bundle (packages and full licence texts taken from the esbuild metafiles, plus the MediaPipe
  runtime that is copied), deterministic, precompressed and served from `/`; the chunks do not grow (P6-T12).
- Docs: the self-hosting guide documents `brand.app_switcher`, the translation fallback, Umami and the browser Sentry, and
  `docker/config.example.yaml` shows the commented key (P6-T12).

### Changed
- Tests: the lobby-waiter resume tests wait until the hub has the connection loss before they move the clock or send a host command,
  so a stalled host no longer ends the session as a ghost (`session.resume_expired`). No production code changed (W18 gate).
- No signaling message type was added or changed (`ProtocolMinor` stays 0, the golden files are identical to 1.17.0). The only REST
  change is the optional `sentry` object of `GET /stats`. The only configuration change is the optional `observability.sentry.browser_dsn`.

### Fixed
- Telemetry: the stack scrubbing no longer lets a multi-line error message imitate a frame, and a Google Translate start still in
  flight is cancelled when the visitor walks into a room (the picker also releases its observer and timer).
- The landing snow canvas debounces its resize (150 ms) and cancels the pending re-seed on unmount.
- `main.share_room` off hides the whole share menu, the QR code included.

### Milestone M3
The Phase 6 exit checks passed on the release candidate: the full Go and frontend suites, the multi-browser end-to-end suite in Docker
(65 tests, 64 passed, 1 skipped, 0 flaky, twice), the real coturn allocation, the compose stack (base, Desktop and every profile),
`govulncheck`, `gosec`, lint with every build tag and the bundle secret scan. The compressed image is 36.43 MB (36,433,687 bytes),
under the 40 MiB limit.

### Known limitations
- Google Translate, Umami and Sentry were proven against test doubles only, not against the real services; the QR code was read back by
  a decoder in the tests, not by a phone.
- The recipient of a translated message does not see "Translated from": it needs a field in the chat payload ([03] 5.2 and 7.3), so
  the end-to-end test for it is still `test.fixme`.
- 15 of the 77 button flags are not yet connected to a control (`chat.attach`, `caption.language`, `position`, `maximize`, `save`
  and `engine`, `settings.noise_suppression`, `settings.virtual_background` and the `whiteboard.*` tools): setting them has no effect
  for now.
- Some Vitest and Go tests use fixed timeouts (5 s to 120 s) and fail on a saturated or suspended host; each passes alone on a normal
  load. A lobby timeout that reaches a room just before the loss of the waiter's connection ends that session, and the waiter rejoins.
- The CI coturn step has not yet run on a hosted runner, and no test of this release ran on real devices; run the two-device smoke of
  the release checklist before you rely on a deployment.

### Upgrade note
Aedes keeps room state in memory. Upgrading restarts the server: running meetings end, browsers reconnect and rejoin, and anything
held only by the server is lost. Plan it for a quiet moment ("Upgrades and restarts" in `docs/self-hosting.md`). Nothing in the
configuration is required: the app switcher, the translation fallback and the telemetry stay off until you set their keys.

## [1.17.0] - 2026-12-02

This release closes Phase 5: the web app is available in 27 languages, the room page mounts the media controls that were still
missing (snapshot, full screen, Picture-in-Picture, wake lock), and the end-to-end suite now covers resilience (resume, ICE restart,
shutdown) and the room features, with an accessibility scan. The server did not change.

### Added
- Web app, languages: English plus 26 translations (ar, bn, de, es, fa, fr, hi, hu, id, it, ja, ko, mr, pl, pt, ru, sr, sw, ta, te,
  th, tr, uk, ur, vi, zh), loaded lazily per language and namespace, so the translations do not grow the initial bundle (+490 B for
  the `tNode` helper; the media controls of P5-T19 add about 6 KB, `app.js` 541 KB raw / 140 KB brotli). The binary grows by about 5.6 MiB because the language files are embedded. Arabic, Persian and Urdu are right-to-left and
  follow the document direction through logical CSS properties. A visitor can override the language per browser (Settings, Languages
  tab). Plural strings carry the `Intl.PluralRules` categories of each language, and sentences built from pieces became whole keys;
  `tNode` places a rendered element inside a translated sentence so each language orders the words itself. Regional variants map to
  the shipped language: `zh-TW` to Simplified Chinese (`zh`), `pt-PT` to Brazilian Portuguese (`pt`), `sr-Latn` to Cyrillic Serbian
  (`sr`). `frontend/scripts/i18n-extract.mjs --all-languages` completes the language files and checks keys, normalisation, plural
  categories and `{{variables}}`; CI runs it with `--max-todo 0` (P5-T29).
- Web app, room page: room snapshot, full screen, Document Picture-in-Picture and per-tile snapshot, full screen and PiP entries
  (compact room view, off when embedded, all gated by the button flags; on a narrow header the snapshot and the floating window move
  to the More menu). A "Keep screen on" row in the More menu and an audio-only policy on phones use the wake lock, released when the
  room closes. Full screen is not offered when the browser says it is disabled, and the Document PiP window follows `lang` and `dir`
  of the page (P5-T19).
- Tests: resilience end-to-end specs. A 10 s outage keeps the session (same `peerId`, no peer connection created or closed, chat
  arrives once); a longer one gives a clean rejoin as a new peer (`@heavy`); a killed WebSocket with a refused token mint backs off,
  resumes and replays; a cloned session gets 4007; SIGTERM shows the restart banner and both clients rejoin by themselves; with
  coturn, a short outage recovers with `restartIce` and a long one escalates to a rebuild. The ICE specs need `AEDES_E2E_TURN_*`
  (skipped without them, failing when `CI` is set). `frontend/tests/e2e/fixtures/run-in-docker.sh` runs the suite in the Playwright
  image on a dedicated network with coturn (`coturn.sh`, shared with CI) (P6-T05).
- Tests: feature end-to-end specs for files (50 MB with completion ack and SHA-256, 3 x 50 MB in parallel with a memory budget),
  breakout (no leaked peer connections), lobby, password, `#clavis` (the key never reaches the address bar, a frame, a request or a
  log), whiteboard, polls, embed and the AI assistant against a fake OpenAI server. `@axe-core/playwright` is a new dev dependency:
  the accessibility scan covers the prejoin, password, lobby, settings (every tab), polls and breakout dialogs and the AI settings in
  both themes (P6-T06).

### Changed
- CI: the `e2e` job starts a coturn container on a dedicated Docker network so the ICE specs run, and its timeout is 40 minutes.
  The nightly `e2e-heavy` job sets `AEDES_E2E_HEAVY=1` (without it the `@heavy` filter selected no test).
- Contrast: text in the feature styles uses `--text-secondary` instead of `--text-muted` to pass the `color-contrast` rule of axe.
  This departs from the brand document, which assigns the muted token to secondary text.
- No signaling message type was added or changed (`ProtocolMinor` stays 0) and no REST path changed. No configuration key was added,
  removed or renamed.

### Fixed
- "Use here" and "Join again" no longer leave the tab on "Connecting...": when the new join is answered `room.name_taken` (or
  fails), the join page shows the prejoin again with the localized error and the name field focused (P6-T05).
- AI settings: a custom endpoint typed as a private IP literal, `localhost` or `localhost.` reads "private network" when the server
  answers `ip_literal` or gives no reason (P6-T06).
- Restarting the room flow with a refused avatar now reports an error to the caller instead of ignoring it.

### Known limitations
- The translations were written with assistance and have **not** been reviewed by native speakers; expect wording to improve.
  `zh-TW`, `pt-PT` and `sr-Latn` show the language named above, not a regional version.
- The recipient of a translated message does not see "Translated from": it needs a field in the chat payload ([03] 5.2 and 7.3), so
  the end-to-end test for it is `test.fixme`.
- 15 of the 77 button flags are not yet connected to a control (`chat.attach`, `caption.language`, `position`, `maximize`, `save`
  and `engine`, `settings.noise_suppression`, `settings.virtual_background` and the `whiteboard.*` tools): setting them has no effect
  for now.
- The captions end-to-end specs run with a stub of the speech recognition only.
- The CI coturn step has not yet run on a hosted runner, and no test of this release ran on real devices; run the two-device smoke of
  the release checklist before you rely on a deployment.

### Upgrade note
Aedes keeps room state in memory. Upgrading restarts the server: running meetings end, browsers reconnect and rejoin, and anything
held only by the server is lost. Plan it for a quiet moment ("Upgrades and restarts" in `docs/self-hosting.md`). Nothing in the
configuration changes with this release.

## [1.16.0] - 2026-12-02

This release finishes the chat of the room page (reactions, GIFs, translation), adds the AI assistant, the snippet maker for
embedding, the multi-browser end-to-end suite and the load generator. The server protocol did not change.

### Added
- Web app, chat extras: reactions (chips and a quick picker, a reactions bar with the `e` shortcut and floating reactions with
  a polite announcement), edit and delete with tombstones, an emoji picker, pinned message, copy and read aloud, JSON export per
  conversation, local clear with confirmation, room emoji (one `chat.room_emoji` event for everybody), maximise and minimise of
  the drawer, and `chat=1` in the URL to open the Chat tab once on join. Edit, delete and reaction travel on the open
  DataChannels only (P5-T02).
- Web app, sounds: the `sounds` setting now silences every sound of the room (join, leave, message, emoji). The sound assets are
  synthesised by `frontend/scripts/gen-sounds.mjs`, not recorded (P5-T02).
- Web app, GIF search (`GET /api/v1/gif/*`, 12 per page, KLIPY attribution; a GIF is accepted only from the known media hosts) and
  translation of received messages from the "Translate" item of the message menu and of the composer text, through
  `translate.request`. The controls are hidden when the flag, the server feature or a `*.disabled` answer says so (P5-T03).
- Web app, AI assistant: an Assistant tab in the Tabularium, a settings dialog (server providers or a custom endpoint, model list,
  generation parameters, meeting instructions), private `@ai` and `/ai` questions streamed over REST SSE, broadcast to the room
  through `ai.request`, a meeting summary panel and an "AI · provider" chip in Limen. First-use, `#clavis` and BYOK notices and
  per-room confirmations come first (P5-T26).
- Web app, snippet maker: the page `/maker` generates the code to embed a room (plain iframe, `AedesIframeApi`, the support widget
  as a `data-*` tag or an `AedesWidget.create` call). It reuses the validators of the embeds and never emits a peer token. The
  redirect bridge messages are `aedes:redirect` and `aedes:redirect-ack`; no other message type is accepted (P5-T28).
- Tests: end-to-end specs for 2 to 6 browsers through the real server (full mesh, bitrate ladder, glare between a screen share and a
  camera toggle). The heavy ones (6 browsers, the ninth participant refused) run only with `AEDES_E2E_HEAVY=1` (nightly) (P6-T04).
- Load generator `backend/cmd/loadgen` (build tag `loadgen`): real-protocol load, soak and churn scenarios with relay latency,
  error codes, pprof captures and a `report.md`. A server built with `-tags loadgen` also starts a pprof listener bound to the
  loopback only (`LOADGEN_PPROF_ADDR`); the default binary has none. Results go in `docs/benchmarks/` (P6-T07).

### Changed
- The entry bundle of the web app is about 534 KB raw and 138 KB brotli; the chat tab, GIF picker, translation, assistant panel and
  settings are lazy chunks.
- A BYOK key is persisted in the browser (`aedes.ai.byok.v1`) only when the user chooses "Remember", never over `http` and never
  inside an iframe; it is sent only to the Aedes server, as `X-Aedes-BYOK-*` headers.
- No signaling message type was added or changed (`ProtocolMinor` stays 0) and no REST path changed. No configuration key was added,
  removed or renamed.

### Known limitations
- A chat edit or delete for a participant without an open channel is not retried: a toast says it was "not delivered".
- Emoji sequences joined with U+200D arrive split, because the server removes U+200D from text ([02] §2.7).
- A translation does not know the source language: the result says "Translated to".
- The new interface texts exist in English only; the other languages follow with P5-T29.
- 15 of the 77 button flags are not yet connected to a control (`chat.attach`, `caption.language`, `position`, `maximize`, `save` and `engine`, `settings.noise_suppression`,
  `settings.virtual_background` and the `whiteboard.*` tools): setting them has no effect for now.

- The SLO run (500 rooms x 6, 10 min), a churn run (100 x 6) and the soak (1000 rooms x 6, 30 min) were run on one development machine
  with the server at `GOMAXPROCS=4` (not a 4 vCPU quota) and the generator on the same host: relay p99 1.94 ms (SLO) and 2.36 ms (soak),
  no `server.busy`, peak RSS 674 MiB and 1,288 MiB, flat RSS and goroutines during the soak (with isolated 10 s windows above 50 ms p99, cause not investigated); during join/resume storms the relay p99
  reaches 63.59 ms. A run on a 4 vCPU VM with a separate generator is still to be made. See `docs/benchmarks/`.
- No test of this release ran on real devices; run the two-device smoke of the release checklist before you rely on a deployment.

### Upgrade note
Aedes keeps room state in memory. Upgrading restarts the server: running meetings end, browsers reconnect and rejoin, and anything
held only by the server is lost. Plan it for a quiet moment ("Upgrades and restarts" in `docs/self-hosting.md`). Nothing in the
configuration changes with this release.

## [1.15.0] - 2026-12-01

This release closes Phases 2 and 4: the room page now has the rest of the in-room features (chat, polls, breakout rooms,
lobby, settings, themes, voice commands, server-side captions), the embedding scripts and the leave flow, and there is a
first end-to-end smoke test with two browsers through the real server.

### Added
- Web app, chat: messages travel on the DataChannels of the mesh; a peer whose channel is down gets one `chat.relay`
  through the server, and a private message goes only to its recipient. Conversations (room, assistant, one per
  participant) with unread counts and drafts, 4000-character composer, toasts while the drawer is closed. Markdown is
  rendered with `react-markdown` and `rehype-sanitize`: no raw HTML, only absolute `http(s)` links without
  credentials, images shown as their alt text, code fences highlighted (P5-T01).
- Web app, polls: create, vote, retract, close and delete, live updates and late joiners from `room.joined`; the
  limits come from the welcome of the session. The form applies the same cleaning as the hub, so a poll the hub would
  refuse is not sent (P5-T10).
- Web app, breakout rooms: a manager dialog (1 to 20 rooms, names, 0 to 240 minutes, manual assignment or shuffle,
  move, join, broadcast, close with confirmation), a session strip with the countdown, return and help request, and the
  migration of a participant between rooms on the same WebSocket. The ticket is kept in the tab (`sessionStorage`) so a
  reload finds the way back; leaving from a sub-room ends the visit through the normal leave flow (P5-T11).
- Web app, lobby: the waiting screen (place in line, elapsed time, local preview) and the admission panel for
  presenters (let in, decline, all at once, sound and toast for a new waiter) (P5-T12).
- Web app, voice commands: 64 commands in ten languages (en, it, es, fr, de, pt, ru, zh, ja, ar) on the speech
  recogniser shared with the captions; they listen only while enabled and the microphone is on the air, "leave" asks
  first, and starting a recording is not a voice command (P5-T14).
- Web app, captions through Whisper: the microphone is recorded in short segments and sent as `transcribe.request` (or
  as multipart REST when it does not fit a frame) to the transcription capability of the AI gateway. It is offered when
  the server enables it (`ai.capabilities.transcribe.enabled` with a provider that declares `transcribe`) and the
  browser can record; the start dialog and the consent dialog say that the voice goes to the server (P5-T15).
- Web app, tabbed settings dialog (Room, Recording, Video, Audio, Shared video, Profile, Shortcuts, Connectivity,
  Network, Layout, Languages, About) with the room-wide host controls, camera resolution applied to the live track,
  RNNoise, push-to-talk, device and volume choice, rename and picture (P5-T22).
- Web app, themes, room background and button flags: the presets of `GET /themes`, the operator brand layer and a user
  accent limited to an allow-list of colour tokens and checked for contrast; room wallpaper stored in the browser
  (IndexedDB); `GET /buttons` read through one control table shared by dock, menus, shortcuts, tile menus and voice
  commands (77 flags) (P5-T24).
- Embedding: `AedesIframeApi` (`/embed/iframe-api.js`), the support widget (`/embed/widget.js`, `/widget`) and the
  redirect bridge that hands the post-leave redirect of a framed room to the embedding page. It posts only to the
  parent origin (the entries of `embedOrigins` when there are some), never to `*`, and never carries `#clavis` (P5-T27).
- Web app, leaving and pages: an ordered leave (waits for the recording to be saved and for `room.leave`, at most 20 s)
  before the survey and redirect URL, the `/activeRooms` page, the `/customizeRoom` link maker and the share menu
  (P5-T30).
- Session timer and time-limit badge in the Limen header (P5-T30).
- First end-to-end smoke test (Playwright, Chromium with fake media): two browser contexts through the real server see
  each other, Limen shows the direct path, the microphone toggle reaches the remote tile, leaving removes it (P4-T20).
- Tests only: the concurrency invariant suite and the benchmarks of the room hub (P2-T28).
- Frontend dependencies, all loaded lazily with the first chat message or the first code fence: `react-markdown` 10.1.0,
  `rehype-sanitize` 6.0.0, `remark-gfm` 4.0.1 and `lowlight` 3.3.0 (MIT; highlight.js, which `lowlight` brings, is
  BSD-3-Clause).

### Changed
- Cross-origin requests from the widget: `GET /brand` and `POST /isWidgetRoomActive` (exact paths, preflight
  included) answer CORS for the origins of `http.embed.origins` only, with `Content-Type` as the only allowed header, no
  credentials and `Vary: Origin`. `http.cors.origins` does not apply to them and no other path outside `/api/v1/` is
  touched.
- `GET /themes` serves `themes.default` even when there are no presets or custom tokens (it was `false` unless one of
  those was set); it is `false` only when nothing usable is configured.
- `GET /brand` carries `embedOrigins`: `http.embed.origins` in canonical form (`scheme://host[:port]`, always an array;
  an invalid origin in `http.embed.origins` is refused at start-up, as before).
- Whisper captions are never offered or accepted in a room sealed with a `#clavis` key (the audio would reach the server
  in clear); a running Whisper capture stops when the key turns on.
- The room key (`#clavis`) is not put in email invitations or in Web Share unless the user chooses an explicit "with the
  room key" item, shown only when a key is held; the plain invite is the default.
- No signaling message type was added or changed (`ProtocolMinor` stays 0) and no REST path changed.

### Fixed
- The server warns at start-up (WARN) about every `buttons.<group>.<flag>` the web app does not know, so a typo or a
  camelCase name from an old example no longer does nothing in silence. The value is kept as configured.
- Leaving a breakout room sends one `room.leave`, forgets the ticket and makes no join back to the main room; a refused
  move keeps the user in a working room and the running file transfers; the collaborative editor session is closed when
  the room changes, so a document never syncs with the peers of another room.
- A framed room hands its leave redirect to the embedding page instead of navigating itself.
- Phase exits: a shared-screen tile no longer appears for a peer that is not sharing, and disappears when the share stops; after a join that timed out the room engine is rebuilt, so files, editor, whiteboard, annotations, geolocation and captions work on the retry; the reconnecting and warning notes no longer use the ochre of the TURN relay.
- Whiteboard snapshot for slow clients: the hub paces its parts on the depth of the connection queue (live frames held behind it are released in order), so a slow client with a large board is no longer closed with 4008 in a resume loop; the client keeps waiting while parts arrive.
- The E2E harness config logs at debug (the log attached to a failed smoke test carries session and close events).

### Known limitations
- No test of this release ran in real browsers with real cameras, except the end-to-end smoke test, which runs in
  Docker on Linux with fake media. Run the two-device smoke of the release checklist before you rely on a deployment.
- The phrases of the voice commands have not been reviewed by native speakers.
- 28 of the 77 button flags are not yet connected to a control: setting them has no effect for now.
- `getUserMedia` in the prejoin screen has no timeout: a device that never answers leaves the screen waiting.
- The REST specification does not yet describe `embedOrigins` in `/brand` and the format of `/themes`.

### Upgrade note
Aedes keeps room state in memory. Upgrading restarts the server: running meetings end, browsers reconnect and rejoin,
and anything held only by the server (polls in progress, the lobby queue, runtime room locks, bans, a running time
limit, breakout sessions, annotations, whiteboard snapshots) is lost. Plan the upgrade for a quiet moment. See
"Upgrades and restarts" in `docs/self-hosting.md`. No configuration key was removed or renamed. If you list sites in
`http.embed.origins`, they now also get cross-origin answers from `/brand` and `/isWidgetRoomActive`; check the list
before you upgrade.

## [1.14.0] - 2026-12-01

This release closes Phase 3. The signaling endpoint `/ws` is mounted, so for the first time a browser can join a room
and use everything that 1.12.0 and 1.13.0 implemented on the server.

### Added
- `/ws` is served (it answered 404 up to 1.13.0). `cmd/server` starts the realtime stack (room manager, signaling
  handler, hub dispatcher, AI handlers, TURN refresh, geolocation lookup for accepted tickets) and the REST endpoints
  that need the `apiToken` of a member (`/api/v1/ai/*`, `/api/v1/gif/*`, the Bearer form of
  `/api/v1/turn/credentials`) can now be called by a client (P2-T26).
- Ordered shutdown on SIGINT or SIGTERM: new joins are refused, every hub tells its members (`session.shutdown`,
  then close code 4010) and closes them (the `join`/`disconnect` webhooks see the members leave with
  `server_shutdown`), then the remaining connections and the
  dispatcher stop, the HTTP server drains and the webhook queue is flushed. The hubs get 6/10 of
  `server.shutdown_timeout`; a hub that has not finished by then is abandoned and logged with its `room_id`. A second
  signal, or the hard exit, never waits for the hubs. The server warns at start-up when `server.shutdown_timeout` is too
  short for the one second reserved to the webhook flush (P2-T26).
- Breakout rooms: a breakout session is a set of sub-hubs of the main room, with `breakout.open`, `close`, `move`,
  `join`, `return`, `broadcast`, `help` and `state`, tickets with revocation, timers (end, warning, idle, return
  window), saving and restoring the state of the main room, and no hub waiting for another. A sub-room takes a join only
  with a ticket of its session, and a ban recorded in any room of the family holds in all of them. Configuration:
  `room.breakout.enabled`, `room.breakout.max_rooms` and `room.breakout.max_minutes` (accepted up to 200 and 1440,
  applied as at most 20 rooms and 240 minutes, the protocol limits); the
  welcome `limits.breakoutMaxRooms` follows `room.breakout.max_rooms` (P2-T19).
- Web app, room page: the route `/join/{roomId}` now runs the whole join flow (explicit transition table, join in
  flight across a connection loss waits for its answer), the mesh, reconnection with resume, an ordered leave, the
  announced-shutdown banner with automatic rejoin, the lobby screen, the moderation, recording and settings dialogs,
  and the zones Limen, Spatium, Instrumenta and Tabularium (P4-T19).
- Web app, whiteboard canvas: Fabric canvas, drawing tools, toolbar, live pointers, keyboard shortcuts (`w` opens the
  board for hosts and presenters), image and PDF page import, bridged to the object model of 1.13.0. The panel is lazy
  and follows the server `whiteboard` feature (P5-T06).
- Web app, screen-share annotations over the shared screen: pencil, highlighter, vanishing ink, laser, shapes, text,
  select and move, eraser, undo and redo, hide and clear, PNG and PDF export, owner permission toggle (P5-T08).
- Web app, shared media player: YouTube (`youtube-nocookie.com`), Vimeo and direct mp4, webm, ogg and mp3 files, with
  click-to-play when autoplay is blocked, "Hide for me" and "Close for everyone", late joiners from `room.joined`;
  a link that carries the room key (`#clavis`) is refused (P5-T09).
- Web app, live captions: one speech recognition per tab, shared with the future voice commands; delivery over the
  DataChannel with the `caption.relay` fallback, presenter request and consent, 36 languages, caption box with pin,
  maximise, save and clear (P5-T13).
- Web app, geolocation with consent: a presenter asks from the tile menu, the participant sees a consent prompt and
  nothing is read from the browser until it is accepted; the answer is shown as a card with a plain link to
  OpenStreetMap (P5-T25).
- Metrics of the AI gateway: `aedes_ai_requests_total`, `aedes_ai_request_duration_seconds`,
  `aedes_ai_time_to_first_token_seconds`, `aedes_ai_tokens_total` and `aedes_ai_active_streams` now count the REST
  endpoints and the in-room runner (one INFO log line per request with `ttft_ms`); `aedes_ai_upstream_errors_total` (by
  class), `aedes_ai_ssrf_blocked_total` (by reason, including refusals at dial time), `aedes_ai_models_cache_total`
  (hit, miss, stale, error) and `aedes_ai_config_reload_total` (ok, error; a SIGHUP ignored because
  `ai.hot_reload` is off counts nothing) are now fed. The `provider` label is a configured id, `byok` or `other`
  and never text from the caller (P3-T14).
- Security gates for the AI path: a canary key never appears in errors, logs, access logs, responses, WebSocket
  frames, `/metrics` or reload status, also with a hostile upstream; an AST test fails when a file other than
  `ai/client.go` and `ai/byok.go` reads a provider key (P3-T14).
- Frontend dependencies: Fabric 7.4.0 (MIT) and pdfjs-dist 6.5.438 (Apache-2.0), both loaded lazily when the whiteboard
  is opened. Fabric 7.4.0 includes the fixes for the advisories of the 6.x line, and its optional dependencies no
  longer bring the vulnerable `tar` 6 into the tree; the production `yarn npm audit` is clean. `dependenciesMeta.canvas.built=false` keeps the install from running the native build of Fabric's
  optional `canvas` package.

### Changed
- Room configuration is now applied: `room.max_participants`, `idle_ttl`, `bans_max`, `ban_enabled`, `time_limit`,
  `max_duration`, `single_session_per_identity`, `annotations.*`, `polls.*`, `whiteboard.*` and `breakout.*` reach the
  hubs, and the password worker pool, the password-guess limiter and the TURN issuer are connected to the room manager;
  `signaling.resume_grace` takes effect. `room.polls.*` and `room.whiteboard.*` are quotas that can only tighten the
  limits of the protocol. `room.ban_by_ip` and `room.noise_suppression_default` are still not applied and the server
  warns at start-up when they are set.
- `room.max_participants` cannot be above 64 (the `room.joined` snapshot must fit one 1 MiB frame): a higher value is
  refused at start-up. In a breakout session the limit counts the main room and its sub-rooms together.
- The default of `room.whiteboard.max_objects` is 5000 (it was 2000, which nothing applied): it is the quota of the
  protocol, and `0` or a larger value means the same. If you set the key lower on purpose, nothing changes.
- `ai.providers[].id` cannot be `byok` or `other` besides `custom`: they are the labels of the metrics for a per-request
  endpoint and for an unconfigured id. A configuration that uses them is refused at start-up (`ai.provider.id_reserved`);
  rename the provider.
- `ai.capability_disabled` is HTTP 503 on every AI route (the chat error map answered 403), as the REST error registry
  and the OpenAPI document already said.
- `Permissions-Policy` lists the origins of `frame-src` for `fullscreen` as well (YouTube and the origins of
  `http.csp.extra_frame_src`, reduced to their origin; keywords, bare schemes and wildcards are left out), otherwise
  the `allow="fullscreen"` of the player frame has no effect. Autoplay and the device features are not widened. This
  differs from the specification text (`fullscreen=(self <embed>)`) on purpose.
- The AI rate limiter keeps one per-IP bucket for the WebSocket paths (broadcast, translate) and for REST: the address is
  reduced as the login limiter does (IPv4 as is, IPv4-mapped IPv6 unmapped, IPv6 grouped by its /64 prefix, zone
  dropped). Before, the two paths did not share their key.
- No signaling message type was added or changed (`ProtocolMinor` stays 0) and no REST path changed.

### Fixed
- AI: the time to first token of a summary is measured from the start of the reduce call, not from the request; a
  failed write to the client ends the call as `ai.cancelled`; REST chat and summary streams end when the caller stops
  being a member of the room (checked every 5 s); `/summarize` spends its rate bucket before it decodes the body.
- AI: the BYOK headers are removed from the request by the first middleware of every AI route and by the router's 404
  and 405 for `/api/v1/ai/*`, so a request refused by a gate or the router carries no key; long path segments and query
  values of a custom `base_url` are scrubbed from the text of upstream errors; the model of a custom endpoint is never
  logged; the values of `ai.byok.default_headers` are redacted in `fmt`, JSON, YAML and logs.
- The room hub logs `room_id`, so `log.hash_room_ids` now hashes the room slug in the hub's lines.
- `PeerJoined` carries an immutable profile of the member, so the webhook `join`, the first-join email and the
  geolocation lookup no longer depend on a snapshot of the member list.
- The `access_policy` of a webhook payload is one value of the OpenAPI enum.

### Known limitations
- No test of this release ran in real browsers with real cameras: the frontend is covered by unit and integration tests
  with fakes, and the backend by tests with real WebSocket clients. The Playwright end-to-end suite (fake media in
  Chromium) is task P6-T04 and is not part of this release. Run the two-device smoke of the release checklist before you
  rely on a deployment.
- A whiteboard image taken from a URL is shown only if the host is allowed by the Content-Security-Policy: add it to
  `http.csp.extra_img_src`. Images that are pasted, dropped or imported are reduced in the browser and sent inline,
  and need nothing. The shared player embeds only YouTube by default: add `https://player.vimeo.com` to
  `http.csp.extra_frame_src` for Vimeo.
- The notices of third-party licenses are not yet part of the bundle: the lazily loaded pdf.js (Apache-2.0) and Fabric
  (MIT) are shipped without a license file next to them. Both licenses are permissive; the notice file is still
  to be added.
- An AI stream that fails after it has started (the upstream cuts or errors in the middle of the answer) is not counted
  in `aedes_ai_upstream_errors_total`, which counts the failure of a call, not of a response already being relayed.
- Captions use the speech recognition of the browser: they work where the browser offers it (Chromium based browsers
  mostly) and the audio is processed by the browser's own service. Captions through a Whisper endpoint of the AI gateway
  (server-side transcription, task P5-T15) are not implemented: a request for them is declined.
- The GIF proxy is still not exercised with a production KLIPY key (see 1.13.0).

### Upgrade note
Aedes keeps room state in memory. Upgrading restarts the server: running meetings end, browsers reconnect and rejoin,
and anything held only by the server (polls in progress, the lobby queue, runtime room locks, bans, a running time
limit, breakout sessions, annotations, whiteboard snapshots) is lost. Plan the upgrade for a quiet moment. See
"Upgrades and restarts" in `docs/self-hosting.md`. Before upgrading, check that no AI provider uses the id `byok` or
`other`, and that `room.max_participants` is 64 or less.

## [1.13.0] - 2026-11-25

### Added
- Session resume in the room hub: a member whose connection drops stays a member for the resume grace
  (`signaling.resume_grace`, 30 s) and is shown as `reconnecting`; the relays addressed to it meanwhile are buffered
  (256 messages, 1 MiB) and replayed in order after the fresh `room.joined{resumed:true}`, and `welcome.replayTruncated`
  tells the client when some were lost. The grace expiry removes the member with `room.peer.left{timeout}` and
  re-elects the host. Also `session.token.refresh`, and `room.single_session_per_identity` for authenticated
  identities (P2-T14).
- Moderation: `moderation.mute`, `hide`, `stop_screen` and `noise_suppression` for one member or everybody else,
  `moderation.kick`, `ban` and `eject_all` with `session.kicked` and close code 4004 or 4005, the ban list of a room
  (browser and verified identity, `room.bans_max`) and `moderation.recording_notice`. A session ended by the room
  cannot be resumed (P2-T15).
- Lobby: `lobby.set`, `accept`, `reject`, `accept_all` and `reject_all`, the waiting list for presenters, admission
  that applies every join rule again, a waiting time of 15 minutes and at most 64 waiting sessions per room (P2-T16).
- Room time limit: the first presenter with a duration (join parameter, bounded by `room.max_duration`) or
  `room.time_limit` starts it; `room.timelimit.started`, then `room.timelimit.ended` with 15 s of grace and close code
  4006. An expired room refuses joins with `time_limit_reached` until it is reaped (P2-T17).
- Screen-share annotations: the 15 `annotate.*` messages, stored shapes and texts replayed to late joiners, owner
  permissions and clean-up when the owner stops sharing or leaves (P2-T21).
- Relays with server rules: captions for everybody (`caption.*`), file metadata and aborts (`file.*`), the shared
  player (`player.*`) and geolocation with consent (`geo.*`) (P2-T22).
- REST endpoints of the AI gateway: `GET /api/v1/ai/providers`, `GET /api/v1/ai/providers/{providerId}/models`,
  `POST /api/v1/ai/chat/completions` (SSE), `POST /api/v1/ai/test`, `/summarize`, `/translate` and `/transcribe`,
  behind the room-scoped `apiToken` of a live member (P3-T11).
- GIF search proxy: `GET /api/v1/gif/search` and `GET /api/v1/gif/trending` over the KLIPY API. The key stays on the
  server, only media on KLIPY's CDN hosts are returned and advertisement items are dropped (P3-T13).
- Web app: the whiteboard object model and its synchronisation with the hub (snapshot in parts, optimistic edits,
  pointers, the same sanitising rules as the server, opaque objects in rooms with a `#clavis` key). The canvas is not
  part of this release (P5-T05).

### Changed
- `gif.content_filter` must be one of `off`, `low`, `medium`, `high` (case does not matter; the default is `high`).
  Any other value is refused at start-up, also with `gif.enabled: false` and when it comes from
  `AEDES_GIF_CONTENT_FILTER` or the legacy `KLIPY_CONTENT_FILTER`.
- With `gif.enabled`, the Content-Security-Policy `img-src` lists `static.klipy.com`, `static1.klipy.com` and
  `static2.klipy.com`. Whether or not `gif.enabled` is set, the room hub refuses a plaintext `chat.relay` of kind
  `gif` whose `gifUrl` is not on one of these hosts, with `protocol.invalid_payload` (a body sealed with `#clavis`
  cannot be read by the server and is checked by the receivers).
- `room.password.check` answers as for an unknown room when the room has reached its time limit.
- The generated TypeScript contract gained `GIFMediaHosts` and a reworded comment on `LobbyChangedResult`; no
  signaling message type was added or changed
  (`ProtocolMinor` stays 0). No configuration key or environment variable was added, renamed or removed.

### Not yet available
- The WebSocket signaling endpoint `/ws` is still not mounted in the server (task P2-T26). The room features of this
  release are implemented and tested on their own but no browser can reach them yet, and the REST endpoints that need
  the `apiToken` of a member (`/api/v1/ai/*`, `/api/v1/gif/*`, the Bearer form of `/api/v1/turn/credentials`) cannot
  be called by a client until then: without a token they answer 401.
- Until that wiring the `room.*` settings are still not mapped (`max_participants`, `idle_ttl`, `bans_max`,
  `ban_enabled`, `time_limit`, `max_duration`, `single_session_per_identity`, `annotations.*`, `polls.*`,
  `whiteboard.*` and the others listed for 1.12.0): the defaults of the specification apply, so a room has no time
  limit unless a presenter joins with a duration. `signaling.resume_grace` has no effect either, since no session
  exists without `/ws`. The password worker pool and the attempt limiter are still not connected to the room
  manager.
- The GIF proxy follows KLIPY's public documentation and has not been exercised with a production key: check a search
  and the trending list with your key before relying on it.
- The whiteboard canvas and toolbar, the UI of annotations, lobby, moderation and captions, and breakout rooms arrive
  with their own tasks.

### Known limits
- Stored annotations of a room are bounded to 256 KiB so that the join snapshot stays under 1 MiB: a room holds about
  forty to eighty freehand strokes (depending on their length and on the precision of the coordinates) rather than the
  500 shapes of the count limit. If a snapshot would still be
  too large it is sent without annotations and a warning is logged.
- An annotation can be restored only while its screen is still shared and among the last 700 erasures.

### Upgrade note
Aedes keeps room state in memory. Upgrading restarts the server: running meetings end, browsers reconnect and rejoin,
and anything held only by the server (polls in progress, the lobby queue, runtime room locks, bans, a running time
limit, annotations, whiteboard snapshots) is lost. Plan the upgrade for a quiet moment. See "Upgrades and restarts" in
`docs/self-hosting.md`. Check `gif.content_filter` in your configuration before upgrading (see "Changed").

## [1.12.0] - 2026-11-24

### Added
- Relays in the room hub: `webrtc.offer/answer/ice/restart` between members of one room (never parsed or logged, a
  target in another room is `peer.not_found`), `peer.status`, `peer.rename`, `chat.relay` and `chat.room_emoji`,
  on a common path for the messages a member sends to its room (P2-T13).
- Room access gates: `room.lock`, `room.unlock`, `room.joinlock.set` and `room.password.check`; the password of a
  join (static `password` policy or runtime lock) is checked with bcrypt off the room hub, behind the attempt limiter;
  the join lock and the participant limit are enforced in the hub (the limit is not yet fed from the configuration, see
  "Not yet available") (P2-T11).
- Roles: presenter assignment at join, host re-election when the host leaves (`room.host_reelection`) and
  `moderation.role.set` (P2-T12).
- Polls: create, vote, retract, close, delete and list, with a per-recipient view. A poll takes at most 64 distinct
  voters (P2-T18).
- Whiteboard: the authoritative snapshot of the room (objects, version, undo and redo, quotas), `wb.snapshot.get`, the
  automatic snapshot for a late joiner, pointers and the presenter lock (P2-T20).
- In-room AI: `ai.request`, `ai.cancel` and the `ai.chunk`, `ai.done`, `ai.error`, `ai.policy` pushes, one run per
  room; `translate.request` and `transcribe.request` handlers for the signaling router (P3-T12).
- REST: `GET /api/v1/turn/credentials` accepts the room-scoped `apiToken` of `room.joined` as a Bearer credential,
  checked against the live membership (401 `auth.unauthorized` or `auth.token_expired`, 403 `room.not_joined`)
  (P2-T27).

### Changed
- `GET /api/v1/stats`, `GET /api/v1/meetings`, `GET /api/v1/activeRooms` and the `isRoomActive` page helper now read
  the room manager of the server instead of an empty directory (P2-T27).
- The bcrypt cost accepted for a room `password_hash` is capped at 16 (it was 31): a configuration with a higher cost
  is refused at start-up. Re-hash the password with a cost of 16 or less.
- With AI providers configured, the server probes `/models` of each provider in the background at start-up and logs a
  warning for those that do not answer; the start-up does not wait for the probe.
- No configuration key or environment variable was added, renamed or removed, and the signaling protocol is unchanged
  (`ProtocolMinor` stays 0).

### Fixed
- `RoomManager.Snapshot` no longer reports a room as busy at random when another room made the shared deadline expire.

### Not yet available
- The WebSocket signaling endpoint `/ws` is still not mounted in the server (task P2-T26). The room features of this
  release are implemented and tested on their own but no client can reach them: a browser cannot join a room, and
  `POST /api/v1/session/connect-token` still issues tickets for an endpoint that answers 404.
- Until that wiring, the password worker pool and the attempt limiter are not connected to the room manager: a room
  that requires a password refuses every join and a room cannot be locked. The `room.*` settings of the configuration
  are not mapped yet (`max_participants`, `idle_ttl`, `reaper_interval`, `max_active_rooms`, `hub_queue`,
  `unique_names`, `expose_client_info`, `first_joiner_presenter`, `lobby_default`, `host_reelection`, `polls.*`,
  `whiteboard.*`): the defaults of the specification apply (empty rooms are reaped after 60 s whatever `room.idle_ttl`
  says, and `room.max_participants` is not enforced by the process). `room.joined` carries no TURN servers.
- The REST endpoints of the AI gateway (`/api/v1/ai/*`, task P3-T11) are not mounted yet: `GET /api/v1/ai/providers`
  answers 404 even with `ai.enabled: true`. In this release the `ai` configuration only drives the start-up probe and
  the in-room AI, which is itself unreachable until `/ws` is mounted.
- Session resume with its grace buffer, lobby admission, kick and ban, the time limit, breakout rooms, annotations and
  captions arrive with their own tasks and are refused as unhandled.

### Upgrade note
Aedes keeps room state in memory. Upgrading restarts the server: running meetings end, browsers reconnect and rejoin,
and anything held only by the server (polls in progress, the lobby queue, runtime room locks, whiteboard snapshots) is
lost. Plan the upgrade for a quiet moment. See "Upgrades and restarts" in `docs/self-hosting.md`. Check the bcrypt
cost of any room `password_hash` in your configuration before upgrading (see "Changed").

## [1.11.0] - 2026-11-24

### Added
- Room join pipeline in the room hub: access policy, display-name uniqueness (verified names are exempt), breakout-ticket verification, role
  assignment, lobby hold, the full `room.joined` snapshot, `room.peer.joined` and `room.peer.left` to the other members,
  and `room.leave`. A session is never a member of two rooms, and a private field of a peer (client identity, address,
  password) never reaches another client (P2-T10).
- `HubDispatcher` in the signaling package: turns `room.join` and `room.leave` into hub commands, serialises the
  membership operations of a session and answers each request once (P2-T10).

### Changed
- `room` now imports `auth` for value types and pure functions only (no I/O), so that the access policy is evaluated
  inside the hub; `backend/.golangci.yml` documents the deviation and a test lists the allowed selectors. No
  configuration key or environment variable was added, renamed or removed, and the signaling protocol is unchanged
  (`ProtocolMinor` stays 0).

### Fixed
- The first-join email alert counts a failed send only after its log line is written.
- Webhook delivery logs each outcome before counting it, and the queue-depth gauge is updated atomically.

### Not yet available
- The WebSocket signaling endpoint `/ws` is still not mounted in the server (task P2-T26). The join pipeline and the
  dispatcher of this release are implemented and tested on their own but no client can reach them: a browser cannot join
  a room, and `POST /api/v1/session/connect-token` still issues tickets for an endpoint that answers 404.
- Room access gates are deferred to P2-T11: until then a room that requires a password refuses every join, and the
  runtime room lock, the join lock and `room.max_participants` are not enforced. The other room messages (roles
  and host re-election, relays, resume, lobby admission, bans, time limit, breakout rooms) arrive with their own tasks and
  are refused as unhandled.

### Upgrade note
Aedes keeps room state in memory. Upgrading restarts the server: running meetings end, browsers reconnect and rejoin,
and anything held only by the server (polls in progress, the lobby queue, runtime room locks, whiteboard snapshots) is
lost. Plan the upgrade for a quiet moment. See "Upgrades and restarts" in `docs/self-hosting.md`.

## [1.10.0] - 2026-11-20

### Added
- Signaling router pipeline: size, JSON depth and envelope checks, known-type and session-state checks, de-duplication
  with cached responses, per-connection and per-type rate limits, abuse detection, and dispatch to the room hub with a
  bounded wait (P2-T09).
- Kubernetes manifests in `deploy/kubernetes/`: single-replica server with probes and a read-only, non-root pod, secrets
  as files, ingress, network policy, and coturn as a host-network DaemonSet (P6-T09).
- Self-hosting guide, README, example webhook receiver (a standalone Go module that verifies `X-Aedes-Signature`),
  release checklist, MIT `LICENSE` and this changelog (P6-T10).

### Changed
- Compose and Kubernetes guidance for `server.trusted_proxies`: trust only the proxy itself (the pinned Compose gateway as
  a `/32`, or the ingress controller's pod addresses), never a range that contains clients or other workloads. The
  comments of `docker/.env.example` and `docker/docker-compose.yml` follow the guide; no key was renamed or removed.

### Not yet available
- The WebSocket signaling endpoint `/ws` is not mounted in the server yet. The connection layer, the router pipeline of
  this release and the room handling are implemented and tested on their own, and are wired into the server in a later
  release (task P2-T26). Until then a browser cannot join a room: the server serves the web app, the REST API, TURN
  credentials and the health endpoints, and `POST /api/v1/session/connect-token` issues tickets for an endpoint that
  answers 404.

### Upgrade note
Aedes keeps room state in memory. Upgrading restarts the server: running meetings end, browsers reconnect and rejoin,
and anything held only by the server (polls in progress, the lobby queue, runtime room locks, whiteboard snapshots) is
lost. Plan the upgrade for a quiet moment. See "Upgrades and restarts" in `docs/self-hosting.md`.

## [1.9.0] - 2026-11-20

### Added
- WebSocket connection I/O: bounded outbound queue per connection, heartbeat and the close-code table (P2-T08).
- First-join email alert and asynchronous IP geolocation (P2-T25).
- Local recording in the browser, with its own WebM duration patch (P5-T18).
- Docker Compose stack with coturn and optional AI (Ollama, LiteLLM, Whisper) and SMTP-sink profiles, with a Docker Desktop
  override (P6-T02).

### Fixed
- Several timing-dependent signaling tests now wait for the state they depend on instead of racing the fake clock.

## [1.8.0] - 2026-11-19

### Added
- WebSocket upgrade handler, handshake and session registry (P2-T07).
- Signed webhook dispatcher with retry and backoff, SSRF guard and room-event sink (P2-T23).
- Optional ngrok tunnel and Sentry reporting (both behind build tags), maintenance mode and Umami stats (P6-T11).
- Multi-stage Dockerfile and the `healthcheck` subcommand (P6-T01).
- Collaborative editor over Yjs on the peer-to-peer collaboration channel (P5-T07).
- Peer-to-peer file transfer engine and Files tab (P5-T04).
- Network panel, connectivity test and the `/icetest` page (P5-T20).
- Limen header: room slug, ICE status and connection banner (P4-T13).

### Fixed
- The generated TypeScript contract now carries evaluated numeric constants.

## [1.7.0] - 2026-11-18

### Added
- Server wiring and lifecycle: configuration, logging, graceful shutdown (P1-T21).
- OpenID Connect code flow, guarded pages and identity endpoints (P1-T13).
- Peer manager, mesh controller and ICE server refresh (P4-T09).
- Data channel multiplexer for collaboration and file transfer (P4-T10).
- Connection statistics monitor: path and quality sampling (P4-T11).
- `#clavis` relay end-to-end encryption and DTLS fingerprint attestation (P4-T18).
- Keyboard shortcuts, push-to-talk, dock behaviour and screen-reader announcements (P5-T23).

### Fixed
- `ai.hot_reload` is honoured on `SIGHUP`, request-body reads are bounded, and the server tests no longer depend on the
  embedded web bundle.

## [1.6.0] - 2026-11-18

### Added
- Peer connections with perfect negotiation, role-bound transceivers and ICE recovery (P4-T08).
- Noise suppression (RNNoise in an AudioWorklet) and virtual background (MediaPipe in a worker) (P5-T17, P5-T16).
- Advanced layouts and tile controls; picture-in-picture, Document PiP, wake lock, snapshots and fullscreen
  (P5-T21, P5-T19).
- Moderation UI and room end states; control dock; prejoin with device preview, name, avatar and password dialog
  (P4-T17, P4-T15, P4-T12).
- Legacy REST API v1 (`stats`, `token`, `meetings`, `meeting`, `join`, `activeRooms`) and page helpers: room activity,
  brand, buttons, themes, stats, join routing (P1-T17, P1-T18).
- Health, readiness and Prometheus metrics (P1-T19).
- Host session cookie with `/login`, `/logout`, `/logged` and `/hostIdentity`; single-use connect token for the WebSocket
  handshake (P1-T11, P1-T20).
- Ephemeral TURN credentials and the ICE server list (P1-T15).
- Slack and Mattermost slash commands with secure join grants (P2-T24).
- AI gateway: summarize and translate capabilities (P3-T10, P3-T08).

## [1.5.0] - 2026-11-18

### Added
- REST router with API-key authentication, disabled endpoints, the OpenAPI document and its documentation UI (P1-T16).
- Signaling client: connect ticket, handshake, requests, reconnect and resume (P4-T05).
- App shell with client routing and entry pages (P4-T06).
- Local media core: devices, constraints, tracks, screen share and audio plumbing (P4-T07).
- Spatium video grid and tiles; Tabularium drawer with the Participants tab (P4-T14, P4-T16).
- AI gateway: server-owned prompts with the chat capability, and transcription with a hallucination filter (P3-T07, P3-T09).

## [1.4.0] - 2026-11-17

### Added
- Room actor foundation: clock, ports, commands, hub loop, room manager and idle-room reaper (P2-T06).
- Embedded single-page app serving with SPA fallback, real 404 and HTML injection (P1-T07).
- Security headers, CORS, embed headers and the IP allow-list; per-class HTTP rate limiting (P1-T05, P1-T06).
- AI gateway: SSE parser and relay, per-provider models cache, SSRF guard and stateless bring-your-own-key pass-through
  (P3-T03, P3-T04, P3-T05).
- Protocol golden fixtures, decoder fuzzing and documentation-drift tests (P2-T05).
- Typed event bus, Zustand stores and settings persistence in the frontend (P4-T04).

## [1.3.0] - 2026-11-17

### Added
- HTTP server core with base middleware and the error envelope (P1-T04).
- Authentication building blocks: host users with a bcrypt worker pool and attempt limiter, peer JWT verification and
  issuing with JWKS, service tokens, breakout tickets and room API tokens, composable per-room access policy
  (P1-T09, P1-T10, P1-T12, P1-T14).
- Protocol message registry and the generated TypeScript contract with a drift gate (P2-T04).
- AI gateway: provider registry, OpenAI-compatible client, rate limits, stream semaphore and output budget
  (P3-T02, P3-T06).

## [1.2.0] - 2026-11-17

### Added
- Structured logging with redaction and scrubbing (P1-T03).
- HKDF key hierarchy and the `Principal` type (P1-T08).
- Signaling protocol payloads for session, room, lobby, peer, moderation, WebRTC, chat, captions, whiteboard, annotations,
  files, player, geolocation, polls, breakout rooms, AI and data channels (P2-T02, P2-T03).
- AI configuration, validation rules and hot reload (P3-T01).
- Security checks: bundle secret scan, secret-comparison gate, npm audit policy, ZAP baseline policy and the security
  checklist (P6-T08).

## [1.1.0] - 2026-11-17

### Added
- Configuration: schema, YAML and environment loading, secrets, validation and mapping of legacy environment variables
  (P1-T02).
- Signaling protocol core: envelope, error registry, validators and common types (P2-T01).
- Design tokens, self-hosted fonts and UI primitives; i18n skeleton with lazy namespaces, detection and RTL (P4-T02, P4-T03).
- CI pipeline skeleton with a single required gate (P6-T03).

## [1.0.0] - 2026-11-17

### Added
- Project scaffolding: Go module with lint guardrails, and the frontend with Yarn 4, esbuild, strict TypeScript, ESLint,
  Vitest and Playwright configuration (P1-T01, P4-T01).
