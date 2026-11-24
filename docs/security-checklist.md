# Security checklist

One row per security requirement of Aedes' "Auth and security architecture" (sections 4.1 to 4.8 of the architecture document,
which is kept outside this repository), each mapped to the test or check that proves it, the task that delivers it and its
status. The last block (`SC`) lists the supply-chain and artefact gates that sit outside that section.

A test (`TestSecurityChecklist`, `backend/checklist_test.go`, part of `go -C backend test ./...`) parses this file and fails when:

- a row is malformed, an id is repeated, or one of the eight subsections has no row;
- a row marked `covered` has no reference, or one of its references no longer exists (see below: a mention in a comment does
  not count);
- a row marked `pending` does not name a task from its own "Task" column.

## How to read and update

| Column | Meaning |
|---|---|
| ID | `S4.<subsection>-<nn>` for the security architecture, `SC-<nn>` for the gates. Never renumber: add at the end of a subsection. |
| Requirement | What must hold, self-contained. |
| Verified by | One or more `` `path::Name` `` references relative to the repository root. The kind of file decides what `Name` must be: a Go test function (`func Name(` at the start of a line); a test title for TypeScript/JavaScript tests (inside an `it(`, `test(` or `describe(` call) or a quoted rule name in a lint configuration; a job id or step name in a workflow; a list item or key in a YAML file; a rule id in a `.tsv` policy; a directive in a `.conf` file. On a `pending` row the references are the planned names: the task that delivers the verification replaces them with the real ones. |
| Task | The task or tasks (`Pn-Tnn` and a short name) that deliver the verification. |
| Status | `covered` when every reference exists on `main` today; otherwise `pending <task>`, the first task that has to land the verification. |

When a task lands a verification it flips its rows to `covered` in the same change. The test logs the `pending` rows whose
references already exist so that they get promoted.

## Section 4.1 Identity sources

| ID | Requirement | Verified by | Task | Status |
|---|---|---|---|---|
| S4.1-01 | Configured host-user credentials equal to the well-known defaults (`username`/`password`) are refused at startup. | `backend/internal/config/load_test.go::TestLoadInvalidFixtures` | P1-T02 configuration | covered |
| S4.1-02 | Host-user login verifies the password in constant time, with equalised timing for unknown users, behind an attempt limiter. The password is held as `config.Secret` (or a type marked `//aedes:secret`) and compared with its `Equal` method or `subtle.ConstantTimeCompare`, so that the static gate sees it. | `backend/internal/auth/hostusers_test.go::TestHostUsers`, `backend/internal/auth/hostusers_test.go::TestHostUsersTimingEqualised`, `backend/internal/auth/hostusers_test.go::TestHostUsersMixedCostsTimingEqualised`, `backend/internal/auth/hostusers_test.go::TestHostUsersVerifyAsync`, `backend/internal/auth/password_test.go::TestAttemptLimiter` | P1-T09 host users and attempt limiter | covered |
| S4.1-03 | Peer JWT: `exp`, `nbf`, `aud`, `iss` and the token-type claim are checked; `alg=none` and HS/RS key confusion are rejected; oversized tokens are refused before parsing. | `backend/internal/auth/jwt_test.go::TestJWT` | P1-T10 peer JWT | covered |
| S4.1-04 | The peer JWT travels only in the body of the connect-token request: it is not read from the URL or from an `Authorization` header, and neither it, the service tokens, the join grant nor the ticket reach the logs. | `backend/internal/api/v1_connect_token_test.go::TestConnectTokenNoAuthorizationHeaderNoURLToken`, `backend/internal/api/v1_connect_token_test.go::TestConnectTokenNothingSecretIsLogged`, `backend/internal/api/v1_connect_token_test.go::TestConnectTokenPeerJWT` | P1-T20 connect token | covered |
| S4.1-05 | OIDC: authorization-code flow with PKCE, the state and verifier sealed in a short-lived cookie, verified email only. | `backend/internal/auth/oidc_test.go::TestOIDC` | P1-T13 OIDC | covered |
| S4.1-06 | Service tokens (create-room, identity, presenter) are purpose-bound, short-lived and verified when minted; the hub receives only verified claims. | `backend/internal/auth/servicetokens_test.go::TestServiceTokens` | P1-T12 service tokens | covered |
| S4.1-07 | Connect ticket: 32 random bytes, 60 seconds, single use, not bound to a room, optionally bound to the client IP prefix; only its SHA-256 is stored. | `backend/internal/signaling/session_test.go::TestTicketFormat`, `backend/internal/signaling/session_test.go::TestTicketStoresOnlyHash`, `backend/internal/signaling/session_test.go::TestTicketReuse`, `backend/internal/signaling/session_test.go::TestTicketConsumeConcurrentOneWinner`, `backend/internal/signaling/session_test.go::TestTicketExpiry`, `backend/internal/signaling/session_test.go::TestTicketBindIP`, `backend/internal/signaling/session_test.go::TestTicketRegistryBoundedNoEviction`, `backend/internal/api/v1_connect_token_test.go::TestTicket` | P1-T20 connect token | covered |
| S4.1-08 | The Mattermost join grant cookie is `HttpOnly; Secure; SameSite=Lax`, scoped to `/api/v1/session`; the grant is opaque, single use, expires in 2 minutes, and each person opening the link gets their own grant, live grants are capped per room and never evicted. | `backend/internal/api/mattermost_test.go::TestMattermostJoinGrant`, `backend/internal/api/mattermost_test.go::TestMattermostJoinGrantExpires`, `backend/internal/api/mattermost_test.go::TestMattermostJoinGrantPerTokenCap`, `backend/internal/api/mattermost_test.go::TestMattermostJoinGrantGroupLink`, `backend/internal/api/mattermost_test.go::TestMattermostJoinGrantFullStoreRefuses` | P2-T24 Slack and Mattermost | covered |
| S4.1-16 | The Mattermost join grant is consumed (single use) when the connect token is minted, and the response clears the cookie. | `backend/internal/api/v1_connect_token_test.go::TestConnectTokenJoinGrant` | P1-T20 connect token | covered |
| S4.1-09 | Issued peer JWTs default to a 1 hour lifetime and are clamped to the configured maximum (default 7 days); a longer request never yields a longer token. | `backend/internal/auth/jwt_test.go::TestJWTIssueClampsTTL` | P1-T10 peer JWT | covered |
| S4.1-10 | OIDC login honours `allowed_domains` and `required_groups` claim checks: a verified identity outside them is refused. | `backend/internal/auth/oidc_test.go::TestOIDCClaimChecks` | P1-T13 OIDC | covered |
| S4.1-11 | A principal's allowed rooms are matched as globs (`*` for any, prefix globs) without regular-expression injection. | `backend/internal/auth/principal_test.go::TestPrincipalAllowsRoom`, `backend/internal/auth/principal_test.go::TestPrincipalMatchRoomGlob` | P1-T08 key hierarchy and principal | covered |
| S4.1-12 | An anonymous principal becomes presenter only through the first-joiner rule, assigned atomically inside the room hub. | `backend/internal/room/roles_test.go::TestFirstJoinerPresenter` | P2-T12 roles | pending P2-T12 |
| S4.1-13 | The session cookie is `__Host-aedes_sess`: AES-256-GCM sealed, `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, no `Domain`, 12 hours sliding. | `backend/internal/auth/session_test.go::TestSessionCookie`, `backend/internal/api/pages_t11_test.go::TestLogin` | P1-T11 session cookie | covered |
| S4.1-14 | The room-scoped REST `apiToken` expires in 15 minutes and is bound to its room, session, role and scope; its signing key is never usable for another token type. Refresh on request and the per-use room membership re-check belong to the REST API and are verified by its own tests. | `backend/internal/auth/servicetokens_test.go::TestAPIToken`, `backend/internal/api/roomsession_p2t27_test.go::TestRoomSessionAuthRefusals`, `backend/cmd/server/main_p2t27_test.go::TestRoomSessionAuthWiring` | P1-T12 service tokens, P2-T27 room directory | covered |
| S4.1-15 | Breakout tickets carry a `jti` for revocation, are bound to the client's `clientUuid` (constant-time check) and expire after 12 hours. The revocation list is hub state and is verified by the breakout tests. | `backend/internal/auth/servicetokens_test.go::TestBreakoutTicket` | P1-T12 service tokens | covered |
| S4.1-17 | The peer JWT never appears in the WebSocket URL or in the WebSocket frames: the upgrade accepts only the connect ticket. | `backend/internal/signaling/handler_test.go::TestHandshake` | P2-T07 WebSocket handler | covered |
| S4.1-18 | A peer's `clientUuid`, address, password and identity never reach another client: `PeerInfo` has no field for them, neither the join snapshot nor `room.peer.joined` nor `lobby.list` carries them, and `room.expose_client_info: false` drops the client description too. | `backend/internal/room/join_test.go::TestSnapshotHidesPrivateFields`, `backend/internal/room/join2_test.go::TestJoinLobbyHoldsGuests` | P2-T10 join pipeline | covered |
| S4.1-19 | The hub verifies a breakout ticket at join before it lets the ticket stand in for the password, the lobby or the host protection: signature and expiry (the grace after expiry is for the way back to the main room only), the room it was issued for, the `clientUuid` it is bound to and the identity it is tied to; without a token service nothing is accepted. | `backend/internal/room/join2_test.go::TestJoinBreakoutTicket`, `backend/internal/room/join2_test.go::TestJoinBreakoutTicketBypassesPasswordLobbyAndHostProtection` | P2-T10 join pipeline | covered |

## Section 4.2 Room access policy

| ID | Requirement | Verified by | Task | Status |
|---|---|---|---|---|
| S4.2-01 | Access modes (`open`, `password`, `jwt`, `oidc`) compose: the mode list is any-of, the runtime gates (lock, join lock, lobby, bans, participant limit, time limit) are all-of on top, and the first matching rule wins. | `backend/internal/auth/policy_test.go::TestPolicy`, `backend/internal/auth/policy_test.go::TestPolicyResolve`, `backend/internal/room/access_test.go::TestPasswordCheck` | P1-T14 access policy, P2-T11 access gates | pending P2-T11 |
| S4.2-02 | Password mode: attempt limiter (5 failures per 15 minutes per `ip\|room`, then blocked for 15 minutes), bcrypt verified in the worker pool, never on the hub goroutine. | `backend/internal/auth/password_test.go::TestBcryptPool`, `backend/internal/room/access_test.go::TestPasswordCheck` | P1-T09 host users and attempt limiter, P2-T11 access gates | pending P2-T11 |
| S4.2-03 | A static room password in the configuration must be a bcrypt hash: the plain `password` key is rejected. | `backend/internal/config/load_test.go::TestLoadInvalidFixtures` | P1-T02 configuration | covered |
| S4.2-04 | There is no process-global "host is authenticated" flag: a second client behind the same IP is not authorised by another client's login. | `backend/internal/auth/session_test.go::TestNoIPGlobalAuth`, `backend/internal/api/pages_t11_test.go::TestNoIPGlobalAuth` | P1-T11 session cookie | covered |
| S4.2-05 | The runtime lock password lives only as a bcrypt hash inside the hub and is never echoed in peer lists, snapshots or REST responses. | `backend/internal/room/access_test.go::TestLockPasswordNeverEchoed` | P2-T11 access gates | pending P2-T11 |
| S4.2-06 | Room creation can be restricted to authenticated hosts (`host_protected`) and joins to authenticated principals (`user_auth`); guests may still join existing rooms when only creation is restricted. | `backend/internal/auth/policy_test.go::TestPolicyCreationGating` | P1-T14 access policy | covered |
| S4.2-07 | The participant limit is enforced by the hub (a full room denies the join), not by the client. | `backend/internal/room/access_test.go::TestMaxParticipants` | P2-T11 access gates | pending P2-T11 |
| S4.2-08 | Whether a room is new (host protection) is decided by the hub from its own state at the moment the join is applied, never from "the manager created the hub": a guest cannot become the first member of a host-protected room however the joins race, and a room that needs a password never opens without one. | `backend/internal/room/join_test.go::TestJoinHostProtectedFollowsTheStateOfTheHubNotItsCreation`, `backend/internal/room/join_test.go::TestJoinPolicyDecisions` | P2-T10 join pipeline | covered |
| S4.2-09 | A client never creates a breakout room, and a main room is not created only to refuse its first joiner (the denial comes before the hub exists). | `backend/internal/signaling/dispatch_test.go::TestJoinBreakoutIdIsNeverCreatedForAClient`, `backend/internal/signaling/dispatch_test.go::TestJoinDeniedIsATypedResponseAndCreatesNoRoom` | P2-T10 join pipeline | covered |

## Section 4.3 Key hierarchy

| ID | Requirement | Verified by | Task | Status |
|---|---|---|---|---|
| S4.3-01 | The root secret must carry at least 32 bytes of entropy: placeholders, short and low-entropy values are refused at startup. | `backend/internal/config/validate_test.go::TestValidateSecretStrength`, `backend/internal/config/validate_test.go::TestValidatePlaceholders` | P1-T02 configuration | covered |
| S4.3-02 | Each purpose has its own HKDF-SHA256 subkey (`salt="aedes"`, `info="aedes/v1/<purpose>"`): deterministic, 32 bytes, pairwise different, dependent on the root. | `backend/internal/auth/keys_test.go::TestKeyringGoldenVectors`, `backend/internal/auth/keys_test.go::TestKeyringDistinctPurposesNeverEqual`, `backend/internal/auth/keys_test.go::TestKeyringDeterministicAndRootDependent` | P1-T08 key hierarchy and principal | covered |
| S4.3-03 | Every token carries a token-type claim and a token minted for one purpose never verifies for another. | `backend/internal/auth/servicetokens_test.go::TestServiceTokens` | P1-T12 service tokens | covered |
| S4.3-04 | Secrets that are not derived from the root (`turn.secret`, `webhook.secret`, provider keys, ...) are operator-provided and accept the `_FILE` indirection. | `backend/internal/config/env_test.go::TestEnvSecretFileIndirection`, `backend/internal/config/env_test.go::TestEnvEverySecretKeyAcceptsFile` | P1-T02 configuration | covered |
| S4.3-05 | Resume tokens and tickets are 32 random bytes; only their SHA-256 is stored; the resume token rotates at every welcome. | `backend/internal/signaling/resume_test.go::TestResume` | P2-T14 resume | pending P2-T14 |
| S4.3-06 | A key ring never prints, serialises or retains its secrets: every rendering is redacted and the root is not kept. | `backend/internal/auth/keys_test.go::TestKeyringNeverPrintsSecrets`, `backend/internal/auth/keys_test.go::TestKeyringDoesNotRetainRoot` | P1-T08 key hierarchy and principal | covered |

## Section 4.4 TURN ephemeral credentials

| ID | Requirement | Verified by | Task | Status |
|---|---|---|---|---|
| S4.4-01 | Username `<expiryUnix>:<peerId>`, credential `base64(HMAC-SHA1(turn.secret, username))`, checked against golden vectors of the coturn `use-auth-secret` algorithm. | `backend/internal/turn/credentials_test.go::TestTurnCredentials` | P1-T15 TURN credentials | covered |
| S4.4-02 | The credential lifetime is bounded between 5 minutes and 24 hours. | `backend/internal/config/validate_test.go::TestValidateRules` | P1-T02 configuration | covered |
| S4.4-03 | Static TURN username/password carried over from a legacy configuration are refused. | `backend/internal/config/legacy_test.go::TestLegacyStaticTURNCredentialsAreRefused` | P1-T02 configuration | covered |
| S4.4-04 | The TURN secret never reaches the browser: responses carry only the derived credential. | `backend/internal/turn/credentials_test.go::TestTurnEndpointNeverReturnsSecret` | P1-T15 TURN credentials | covered |
| S4.4-05 | The credentials endpoint is reachable only with the host session cookie or, anonymously, with `turn.icetest_public` and an injected per-IP limiter (closed when none is injected), with the lifetime clamped to 600 seconds; a Bearer credential is refused until the room-session hook exists. | `backend/internal/api/v1_session_test.go::TestTurnEndpoint` | P1-T15 TURN credentials | covered |
| S4.4-06 | coturn is hardened: `denied-peer-ip` for private ranges, `no-multicast-peers`, quotas, no loopback peers. | `docker/coturn/turnserver.conf::denied-peer-ip`, `backend/p6t02_compose_test.go::TestP6T02CoturnConfigHardening`, `backend/internal/turn/coturn_integration_test.go::TestCoturnAllocation` | P6-T02 docker compose | covered |
| S4.4-07 | The ICE list is built from one configuration snapshot with the configured TTL; `turn.force_relay` selects the relay-only transport policy and is rejected without TURN. | `backend/internal/turn/iceservers_test.go::TestICEServers` | P1-T15 TURN credentials | covered |
| S4.4-08 | Fresh credentials are delivered with every join and resume and refreshed before they expire (`session.welcome`, `room.joined`, `session.ice_refresh`). | `backend/internal/signaling/router_test.go::TestICERefresh` | P2-T09 router pipeline | covered |

## Section 4.5 Network edge controls

| ID | Requirement | Verified by | Task | Status |
|---|---|---|---|---|
| S4.5-01 | The IP allow-list applies to every route, including `/ws` (refused before the handshake), static assets and `/metrics`. | `backend/internal/httpserver/middleware/ipallow_test.go::TestIPAllow` | P1-T05 security middleware | covered |
| S4.5-02 | `X-Forwarded-For` / `Forwarded` are trusted only when the TCP peer is in `server.trusted_proxies`. | `backend/internal/httpserver/middleware/realip_test.go::TestRealIP`, `backend/internal/httpserver/middleware/realip_test.go::TestRealIPSpoofingFromUntrustedClientIsHarmless` | P1-T04 HTTP core | covered |
| S4.5-03 | HTTP rate limits per route class answer 429 with `Retry-After`; the bucket map is bounded. | `backend/internal/httpserver/middleware/ratelimit_test.go::TestRateLimitBucketTableIsBounded`, `backend/internal/httpserver/middleware/ratelimit_test.go::TestRateLimitBurstRefillAndHeaders` | P1-T06 rate limiting | covered |
| S4.5-04 | WebSocket rate limiting per connection and message class, with escalation for abusive clients. | `backend/internal/signaling/ratelimit_test.go::TestWSRateLimit`, `backend/internal/signaling/abuse_test.go::TestAbuseThresholdCloses4009` | P2-T09 router pipeline | covered |
| S4.5-05 | `/ws` origin check: allow-list only; a missing `Origin` is refused unless `signaling.allow_missing_origin` is set. | `backend/internal/signaling/handler_test.go::TestOrigin` | P2-T07 WebSocket handler | covered |
| S4.5-06 | CORS only on `/api/v1/*`, allow-list, no credentials, never `*`. | `backend/internal/httpserver/middleware/cors_test.go::TestCORS` | P1-T05 security middleware | covered |
| S4.5-07 | REST body limits (1 MiB, 25 MiB for transcription) and JSON decoders that reject unknown fields. | `backend/internal/api/decode_test.go::TestBodyLimits` | P1-T04 HTTP core | covered |
| S4.5-08 | Values held as `config.Secret`, as a type marked `//aedes:secret`, or returned by a function marked `//aedes:secret-result` (key material) are never compared with `==`, `!=`, ordering, `switch`, `bytes.Equal`, `strings.EqualFold`, `strings.HasPrefix`, `slices.Equal`, `reflect.DeepEqual`, ...: only `Secret.Equal`, `subtle.ConstantTimeCompare` or `hmac.Equal`. A comparison that is not an authentication check carries an inline `//aedes:allow-secret-compare <reason>`; a waiver that suppresses nothing fails the test. The gate does NOT see secrets that are plain `string`/`[]byte` at the boundary: rows S4.1-02, S4.5-09 and S4.5-10 oblige the tasks that deliver them to hold them as `config.Secret` or a marked type. | `backend/secretcmp_test.go::TestNoForbiddenSecretComparisons`, `backend/secretcmp_test.go::TestSecretCompareDetectsForbiddenForms`, `backend/internal/config/types_test.go::TestSecretEqualNeverMatchesAnUnsetSecret` | P6-T08 security checks | covered |
| S4.5-09 | API-key authentication: raw or `Bearer`, compared in constant time (keys held as `config.Secret` or hashed with SHA-256 in memory, never compared as plain strings), 401 `auth.invalid_api_key`, disabled endpoints answer 403. | `backend/internal/api/router_test.go::TestAPIKeyAuth` | P1-T16 API router and API keys | covered |
| S4.5-10 | The Slack signature is verified in constant time over the raw request body, with a 300 second timestamp window; the Slack signing secret is held as `config.Secret` and the MAC compared with `hmac.Equal`. The Mattermost command token is compared in constant time (`Secret.Equal`). | `backend/internal/webhook/slack_test.go::TestSlackSignature`, `backend/internal/api/mattermost_test.go::TestMattermostRejections` | P2-T24 Slack and Mattermost | covered |
| S4.5-12 | The outbound webhook signature is computed over the raw body and receivers can verify it in constant time. | `backend/internal/webhook/dispatcher_test.go::TestSign` | P2-T23 Webhooks | covered |
| S4.5-11 | AI gateway limits: per-IP, per-room and per-peer buckets checked in that order with exact refund when a later one refuses, per-capability buckets, non-blocking stream semaphores released exactly once, an hourly output-token budget per room, and bounded memory (idle GC, `ForgetRoom`, key cap) with no goroutine. | `backend/internal/ai/ratelimit_test.go::TestAIRateLimitRefundsEarlierBucketsWhenALaterOneRefuses`, `backend/internal/ai/ratelimit_test.go::TestSemaphoreReleaseIsIdempotent`, `backend/internal/ai/ratelimit_test.go::TestBudgetOverBudgetRefusesUntilTheWindowFrees`, `backend/internal/ai/ratelimit_test.go::TestAIRateLimitGarbageCollection` | P3-T06 AI rate limits | covered |

## Section 4.6 HTTP response headers

| ID | Requirement | Verified by | Task | Status |
|---|---|---|---|---|
| S4.6-01 | `Content-Security-Policy` exactly as specified (`script-src 'self' 'wasm-unsafe-eval'`, `object-src 'none'`, `connect-src` with the public WebSocket host, `frame-ancestors` from the embed origins or `'none'`, ...). | `backend/internal/httpserver/middleware/securityheaders_test.go::TestSecurityHeaders` | P1-T05 security middleware | covered |
| S4.6-02 | `X-Frame-Options: DENY` unless embed origins are configured; `frame-ancestors` governs otherwise. | `backend/internal/httpserver/middleware/embedheaders_test.go::TestEmbedHeaders` | P1-T05 security middleware | covered |
| S4.6-03 | `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy: same-origin-allow-popups`, a `Permissions-Policy` matching the iframe `allow=` list, HSTS only over TLS. | `backend/internal/httpserver/middleware/securityheaders_test.go::TestSecurityHeaders` | P1-T05 security middleware | covered |
| S4.6-04 | Hashed assets are cached as immutable, `index.html` is `no-store`. | `backend/internal/web/spa_test.go::TestSPA` | P1-T07 embedded SPA | covered |
| S4.6-05 | The shipped styles contain no third-party URL (the strict `style-src`/`font-src`/`img-src` rely on it). | `frontend/src/ui/bundle.test.ts::no third-party URLs into the stylesheet` | P4-T02 design tokens and primitives | covered |
| S4.6-06 | The SPA never uses `dangerouslySetInnerHTML`. | `frontend/eslint.config.js::react/no-danger` | P4-T01 frontend scaffolding | covered |
| S4.6-07 | CSP audit of the inline-style exception: an end-to-end run serves the application with a `Content-Security-Policy-Report-Only` header that carries the TARGET policy (the production policy without `'unsafe-inline'` in `style-src`), collects `securitypolicyviolation` events with a page-level listener and asserts zero violations. The enforced production policy cannot be used for this: it allows inline styles and would never report them. The Playwright harness owns it. | `frontend/tests/e2e/csp.spec.ts::no CSP violations` | P6-T04 Playwright harness | pending P6-T04 |

## Section 4.7 Log redaction and privacy

| ID | Requirement | Verified by | Task | Status |
|---|---|---|---|---|
| S4.7-01 | The log handler redacts keys matching the sensitive pattern (password, secret, token, API key, authorization, cookie, credential, `clavis`, SDP) and scrubs `scheme://user:pass@`, `Bearer ...` and the connect-ticket query parameter. | `backend/internal/logging/redact_test.go::TestRedactCanaryEveryHandlerPath`, `backend/internal/logging/redact_test.go::TestRedactKeyRegex`, `backend/internal/logging/redact_test.go::TestRedactScrubString`, `backend/internal/logging/redact_more_test.go::TestRedactCanaryConnectTicket` | P1-T03 logging and redaction | covered |
| S4.7-02 | `config.Secret` renders as `[redacted]` through fmt, slog, JSON and YAML, and no loaded secret reaches an output. | `backend/internal/config/types_test.go::TestSecretIsRedactedEverywhere`, `backend/internal/config/load_test.go::TestLoadSecretsNeverLeak` | P1-T02 configuration | covered |
| S4.7-03 | Configuration errors and warnings never echo secret values. | `backend/internal/config/validate_test.go::TestValidateErrorsNeverEchoSecretValues`, `backend/internal/config/load_test.go::TestLoadErrorsNeverEchoSecrets` | P1-T02 configuration | covered |
| S4.7-04 | A canary BYOK/API key never appears in logs, access logs or responses. | `backend/internal/ai/redaction_test.go::TestRedaction` | P3-T14 AI security gates | pending P3-T14 |
| S4.7-05 | Free text from clients is length-limited and stripped of C0/C1 control and bidi-override characters. | `backend/internal/protocol/validate_test.go::TestNormalizeText`, `backend/internal/protocol/validate_test.go::TestNormalizeTextRejects` | P2-T01 protocol core | covered |
| S4.7-06 | SDP bodies, ICE candidates, chat payloads, AI prompts and file names (only length and extension) are never logged. | `backend/internal/signaling/router_test.go::TestRouterNeverLogsPayloads` | P2-T09 router pipeline | covered |
| S4.7-07 | HTML-typed server output (the injected `index.html`, emails) goes through `html/template` escaping. | `backend/internal/web/inject_test.go::TestInject`, `backend/internal/notify/email_test.go::TestEmailHTMLEscapesEveryField` | P1-T07 embedded SPA, P2-T25 email alert | covered |
| S4.7-08 | The shipped bundle contains no configured test key, provider key, private key, JWT or `AEDES_*_SECRET` value (CI step `Bundle secret scan`). | `frontend/tools/bundle-secret-scan.test.ts::configured test keys`, `frontend/tools/bundle-secret-scan.test.ts::generic secret patterns`, `.github/workflows/ci.yml::Bundle secret scan` | P6-T08 security checks | covered |
| S4.7-09 | With `log.anonymize_ip` the logged IP addresses are truncated to /24 (IPv4) and /48 (IPv6). | `backend/internal/logging/anonymize_test.go::TestRedactAnonymizeIP`, `backend/internal/logging/redact_test.go::TestRedactHandlerAnonymizesIP` | P1-T03 logging and redaction | covered |
| S4.7-10 | Chat text is rendered as text, and Markdown only through `react-markdown` with `rehype-sanitize`. | `frontend/src/features/chat/markdown.test.tsx::sanitizes` | P5-T01 chat core | pending P5-T01 |

## Section 4.8 `#clavis` relay end-to-end encryption

| ID | Requirement | Verified by | Task | Status |
|---|---|---|---|---|
| S4.8-01 | The shipped code never sends the fragment key to a network, log, `localStorage`, cookie or embedder sink, and never puts `clavis=` in a URL query (artefact-level guard, last line of defence; its limits are documented in the scan script). | `frontend/tools/bundle-secret-scan.test.ts::#clavis misuse`, `.github/workflows/ci.yml::Bundle secret scan` | P6-T08 security checks | covered |
| S4.8-02 | The key is read once at boot, removed from the address bar with `history.replaceState` and kept only in a closure; `sessionStorage` is the only persistence. | `frontend/src/core/crypto/clavis.test.ts::replaceState` | P4-T18 clavis | pending P4-T18 |
| S4.8-03 | `K_relay` / `K_fp` are derived with HKDF-SHA256 (salt = main room id, purpose in `info`) into non-extractable AES-256-GCM keys; the AAD binds kind, room and slot. | `frontend/src/core/crypto/clavis.test.ts::HKDF` | P4-T18 clavis | pending P4-T18 |
| S4.8-04 | The server validates the sealed shape and size only (`enc`, `iv`, `ct`, `kid`) and treats sealed bodies as opaque. | `backend/internal/protocol/validate_test.go::TestEnvelopeSealedValidate`, `backend/internal/protocol/validate_test.go::TestEnvelopeSealable` | P2-T01 protocol core | covered |
| S4.8-05 | DTLS fingerprint attestation: `fpAuth = HMAC-SHA256(K_fp, ...)`; a mismatch refuses the description and closes the pair. | `frontend/src/core/crypto/fingerprint.test.ts::fpAuth` | P4-T18 clavis | pending P4-T18 |
| S4.8-06 | DataChannel messages take the sender identity from the channel, never from the payload. | `frontend/src/core/webrtc/DataChannelMux.test.ts::forged from` | P4-T10 DataChannelMux | pending P4-T10 |
| S4.8-07 | The iframe bridge validates `event.origin` and never posts the key to the embedder. | `frontend/src/embed/bridge.test.ts::origin` | P5-T27 embedding | pending P5-T27 |
| S4.8-08 | End to end: no request, WebSocket frame or log line observed by the server contains the key, and the address bar shows no fragment after boot. | `frontend/tests/e2e/clavis.spec.ts::clavis never leaves the browser` | P6-T06 feature E2E | pending P6-T06 |
| S4.8-09 | The receiver decrypts, shows a "different key" badge on a decryption failure and always sanitises the plaintext after decrypting. | `frontend/src/core/crypto/clavis.test.ts::different key` | P4-T18 clavis | pending P4-T18 |
| S4.8-10 | Only the intended fields are sealed (relayed chat, captions, whiteboard objects, annotations, file metadata, geolocation); polls, signaling, moderation and AI requests stay in clear because the server must read them. | `frontend/src/core/signaling/codec.test.ts::sealed fields` | P4-T18 clavis | pending P4-T18 |

## Supply chain and artefact gates

| ID | Requirement | Verified by | Task | Status |
|---|---|---|---|---|
| SC-01 | Known vulnerabilities in the Go build graph fail CI (`govulncheck`). | `.github/workflows/ci.yml::govulncheck` | P6-T03 CI pipeline | covered |
| SC-02 | Static security analysis of the Go code fails CI (`gosec`, standalone and inside golangci-lint). | `.github/workflows/ci.yml::gosec`, `backend/.golangci.yml::gosec` | P6-T03 CI pipeline | covered |
| SC-03 | Frontend dependencies are audited recursively: production at moderate and above, everything at high and above; reviewed exceptions (advisory id, package, expiry within 180 days, reason) live in `.github/workflows/audit-exceptions.txt`. | `.github/workflows/ci.yml::Dependency audit` | P6-T08 security checks | covered |
| SC-04 | Source maps list only files under `src/` (none is shipped by the production build today). | `frontend/tools/bundle-secret-scan.test.ts::source maps` | P6-T08 security checks | covered |
| SC-05 | The nightly OWASP ZAP baseline has a policy file in which every relaxed rule carries its reason, the security-header and CSP-header-set rules stay FAIL, and the grouped CSP-weakness rule may be WARN but never IGNORE while `style-src` keeps `'unsafe-inline'` (policy validated against ZAP 2.17.0 and by `TestZapRules`). | `.zap/rules.tsv::10038`, `backend/checklist_test.go::TestZapRules`, `.github/workflows/nightly.yml::ZAP baseline` | P6-T08 security checks | covered |
| SC-06 | Permissive licenses only (npm and Go). | `.github/workflows/ci.yml::licenses-npm`, `.github/workflows/ci.yml::licenses-go` | P6-T03 CI pipeline | covered |
| SC-07 | The ZAP baseline runs against the compose stack every night (the nightly job starts as soon as `docker/docker-compose.yml` exists). | `docker/docker-compose.yml::coturn`, `.github/workflows/nightly.yml::ZAP baseline` | P6-T02 docker compose | pending P6-T02 |
