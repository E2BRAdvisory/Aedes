package config

// Config is the complete, typed server configuration ([01] section 6.3).
//
// This file is shared by several tasks and is append-only: one sub-struct per
// section, in the order of the specification, each one documented. A new key goes
// at the end of its section's struct (with a default in defaults.go and, if it can
// be wrong, a rule in validate.go); a new section goes at the end of Config.
// The AI section lives in schema_ai.go so that it can grow without touching this file.
//
// Conventions: YAML keys are snake_case; the environment name of a key is
// AEDES_<SECTION>_<KEY> (nested keys joined by "_"); fields of type Secret also
// accept AEDES_<SECTION>_<KEY>_FILE; durations accept "12h" or integer seconds.
type Config struct {
	Server        ServerConfig        `yaml:"server"`
	Log           LogConfig           `yaml:"log"`
	HTTP          HTTPConfig          `yaml:"http"`
	Auth          AuthConfig          `yaml:"auth"`
	Access        AccessConfig        `yaml:"access"`
	TURN          TURNConfig          `yaml:"turn"`
	Room          RoomConfig          `yaml:"room"`
	Signaling     SignalingConfig     `yaml:"signaling"`
	RateLimit     RateLimitConfig     `yaml:"ratelimit"`
	API           APIConfig           `yaml:"api"`
	Webhook       WebhookConfig       `yaml:"webhook"`
	Integrations  IntegrationsConfig  `yaml:"integrations"`
	Notify        NotifyConfig        `yaml:"notify"`
	AI            AIConfig            `yaml:"ai"`
	GIF           GIFConfig           `yaml:"gif"`
	GeoIP         GeoIPConfig         `yaml:"geoip"`
	Observability ObservabilityConfig `yaml:"observability"`
	Stats         StatsConfig         `yaml:"stats"`
	Tunnel        TunnelConfig        `yaml:"tunnel"`
	Survey        LinkConfig          `yaml:"survey"`
	Redirect      LinkConfig          `yaml:"redirect"`
	Brand         BrandConfig         `yaml:"brand"`
	Themes        ThemesConfig        `yaml:"themes"`
	Buttons       ButtonsConfig       `yaml:"buttons"`
}

// ServerConfig is the listener and process lifecycle.
type ServerConfig struct {
	// Listen is the HTTP(S) listen address, "host:port" (":8080").
	Listen string `yaml:"listen"`
	// PublicURL is the externally visible base URL, used for OIDC redirects,
	// absolute links and the WebSocket origin check ("https://meet.example.com").
	PublicURL string `yaml:"public_url"`
	// TLS terminates TLS in the process; leave empty behind a reverse proxy.
	TLS TLSConfig `yaml:"tls"`
	// TrustedProxies are the IPs/CIDRs whose X-Forwarded-* headers are believed.
	TrustedProxies []string `yaml:"trusted_proxies"`
	// ShutdownTimeout bounds the graceful shutdown (drain, then close).
	ShutdownTimeout Duration `yaml:"shutdown_timeout"`
	// Maintenance answers every application route with a 503 maintenance page (P6-T11);
	// /healthz, /readyz and /metrics keep working. Read at start-up.
	Maintenance bool `yaml:"maintenance"`
}

// TLSConfig is a certificate/key pair on disk.
type TLSConfig struct {
	CertFile string `yaml:"cert_file"`
	KeyFile  string `yaml:"key_file"`
}

// LogConfig is structured logging (log/slog).
type LogConfig struct {
	// Level is debug, info, warn or error.
	Level string `yaml:"level"`
	// Format is json or text.
	Format string `yaml:"format"`
	// AnonymizeIP truncates client IPs in log lines.
	AnonymizeIP bool `yaml:"anonymize_ip"`
	// HashRoomIDs logs a hash of the room id instead of the slug.
	HashRoomIDs bool `yaml:"hash_room_ids"`
}

// HTTPConfig is cross-origin, embedding and network-level access control.
type HTTPConfig struct {
	CORS CORSConfig `yaml:"cors"`
	// Embed lists the origins allowed to frame the app (frame-ancestors, WS Origin allow-list).
	Embed EmbedConfig `yaml:"embed"`
	CSP   CSPConfig   `yaml:"csp"`
	// IPAllow, when non-empty, restricts every route to these IPs/CIDRs.
	IPAllow []string `yaml:"ip_allow"`
	// Compression enables gzip/brotli for static and JSON responses.
	Compression bool `yaml:"compression"`
}

// CORSConfig applies to /api/v1 only.
type CORSConfig struct {
	Origins []string `yaml:"origins"`
}

// EmbedConfig lists the embedding origins.
type EmbedConfig struct {
	Origins []string `yaml:"origins"`
}

// CSPConfig adds sources to the built-in Content-Security-Policy.
type CSPConfig struct {
	ExtraScriptSrc  []string `yaml:"extra_script_src"`
	ExtraStyleSrc   []string `yaml:"extra_style_src"`
	ExtraImgSrc     []string `yaml:"extra_img_src"`
	ExtraConnectSrc []string `yaml:"extra_connect_src"`
	ExtraFrameSrc   []string `yaml:"extra_frame_src"`
	ExtraMediaSrc   []string `yaml:"extra_media_src"`
	ExtraFontSrc    []string `yaml:"extra_font_src"`
}

// AuthConfig is identity: the root secret, host accounts, JWT and OIDC.
type AuthConfig struct {
	// Secret is the root key for every derived key (HKDF): peer JWTs, session
	// cookie, connect tickets. At least 32 bytes of high-entropy data; defaults
	// and placeholders are refused.
	Secret Secret `yaml:"secret"`
	// HostUsers are the accounts allowed to host when access.host_protected is on.
	HostUsers HostUsers `yaml:"host_users"`
	// Presenters are the verified identities (email or subject, "*" = anyone) that join as presenter.
	// The list is read when the OIDC client is built: a SIGHUP does not reload it, a restart does.
	Presenters []string    `yaml:"presenters"`
	JWT        JWTConfig   `yaml:"jwt"`
	Token      TokenConfig `yaml:"token"`
	OIDC       OIDCConfig  `yaml:"oidc"`
}

// JWTConfig is the verification of externally issued peer tokens.
type JWTConfig struct {
	Issuer   string `yaml:"issuer"`
	Audience string `yaml:"audience"`
	// JWKSURL is the key set for RS256 tokens; HS256 tokens use auth.secret.
	JWKSURL string `yaml:"jwks_url"`
	// TTL is the default lifetime of tokens issued by the server.
	TTL Duration `yaml:"ttl"`
}

// TokenConfig bounds issued tokens.
type TokenConfig struct {
	// MaxTTL is the upper bound of any peer token lifetime.
	MaxTTL Duration `yaml:"max_ttl"`
}

// OIDCConfig is the OpenID Connect login.
type OIDCConfig struct {
	Enabled      bool     `yaml:"enabled"`
	Issuer       string   `yaml:"issuer"`
	ClientID     string   `yaml:"client_id"`
	ClientSecret Secret   `yaml:"client_secret"`
	RedirectURL  string   `yaml:"redirect_url"`
	Scopes       []string `yaml:"scopes"`
	// LockName forces the display name to the verified OIDC name.
	LockName bool `yaml:"lock_name"`
	// AllowedDomains restricts logins to these email domains (empty = any).
	AllowedDomains []string `yaml:"allowed_domains"`
	// Required guards the landing/newcall/activeRooms pages behind a login.
	Required bool `yaml:"required"`
	// AllowedRedirectHosts are extra hosts accepted for the callback when the base URL is dynamic.
	AllowedRedirectHosts []string `yaml:"allowed_redirect_hosts"`
	// RequiredGroups restricts logins to identities whose groups claim holds at
	// least one of these values (empty = no group check).
	RequiredGroups []string `yaml:"required_groups"`
	// GroupsClaim names the ID-token claim that lists the groups (empty = "groups").
	GroupsClaim string `yaml:"groups_claim"`
	// AllowedEndpointHosts lists the hosts, besides the issuer's own, that the
	// discovery document may point the authorization, token, JWKS and
	// end-session endpoints at (bare hostnames, no scheme or path). By default
	// every endpoint must share the issuer's host; an IdP that serves them
	// elsewhere (Google: accounts.google.com issuer, oauth2.googleapis.com and
	// www.googleapis.com endpoints) needs its hosts listed here.
	AllowedEndpointHosts []string `yaml:"allowed_endpoint_hosts"`
}

// AccessConfig is who may create and enter rooms.
type AccessConfig struct {
	// HostProtected: only authenticated hosts may create rooms.
	HostProtected bool `yaml:"host_protected"`
	// UserAuth: every joiner must authenticate with a username and password.
	UserAuth bool `yaml:"user_auth"`
	// AllowCreateForAuthUsers lets any OIDC-authenticated user create rooms.
	AllowCreateForAuthUsers bool          `yaml:"allow_create_for_auth_users"`
	Default                 AccessDefault `yaml:"default"`
	// Rules refine Default for rooms whose id matches; first match wins.
	Rules []AccessRule `yaml:"rules"`
}

// AccessDefault is the access mode set applied when no rule matches.
type AccessDefault struct {
	// Mode is a list of open, password, jwt, oidc; modes are composable.
	Mode []string `yaml:"mode"`
}

// AccessRule applies Mode to the rooms whose id matches Match ([01] 4.2).
type AccessRule struct {
	// Match is a glob on the room id ("board-*").
	Match string   `yaml:"match"`
	Mode  []string `yaml:"mode"`
	// PasswordHash is the static room password as a bcrypt hash ("$2a$12$..."), required
	// for the password mode. A plain-text room password is never accepted in configuration.
	PasswordHash Secret `yaml:"password_hash"`
}

// TURNConfig is ICE server provisioning. TURN credentials are always ephemeral
// (HMAC of turn.secret, coturn use-auth-secret); static credentials do not exist.
type TURNConfig struct {
	StunURLs []string `yaml:"stun_urls"`
	TURNURLs []string `yaml:"turn_urls"`
	// Secret is the coturn static-auth-secret; it never leaves the server.
	Secret Secret `yaml:"secret"`
	// CredentialTTL is the validity of an issued credential.
	CredentialTTL Duration `yaml:"credential_ttl"`
	Realm         string   `yaml:"realm"`
	// ForceRelay sets iceTransportPolicy=relay for every peer.
	ForceRelay bool `yaml:"force_relay"`
	// IceTestPublic lets anonymous visitors use /icetest.
	IceTestPublic bool `yaml:"icetest_public"`
}

// RoomConfig is room lifecycle and limits.
type RoomConfig struct {
	MaxParticipants          int  `yaml:"max_participants"`
	UniqueNames              bool `yaml:"unique_names"`
	SingleSessionPerIdentity bool `yaml:"single_session_per_identity"`
	// MaxActiveRooms caps concurrently live rooms; 0 = unlimited.
	MaxActiveRooms int `yaml:"max_active_rooms"`
	// IdleTTL is how long an empty room survives before the reaper closes it.
	IdleTTL              Duration `yaml:"idle_ttl"`
	ReaperInterval       Duration `yaml:"reaper_interval"`
	FirstJoinerPresenter bool     `yaml:"first_joiner_presenter"`
	// HostReelection promotes another peer when the host leaves.
	HostReelection bool `yaml:"host_reelection"`
	LobbyDefault   bool `yaml:"lobby_default"`
	// TimeLimit ends a room this long after the first presenter joins; 0 = none.
	TimeLimit Duration `yaml:"time_limit"`
	// MaxDuration bounds the per-room duration a presenter may request; 0 = unbounded.
	MaxDuration Duration `yaml:"max_duration"`
	BansMax     int      `yaml:"bans_max"`
	BanEnabled  bool     `yaml:"ban_enabled"`
	// BanByIP adds the client IP to the ban key (off: NAT collateral damage).
	BanByIP bool `yaml:"ban_by_ip"`
	// ExposeClientInfo shares browser/OS names in the peer list.
	ExposeClientInfo        bool `yaml:"expose_client_info"`
	NoiseSuppressionDefault bool `yaml:"noise_suppression_default"`
	// HubQueue is the capacity of a hub's command channel.
	HubQueue    int               `yaml:"hub_queue"`
	Polls       PollsConfig       `yaml:"polls"`
	Breakout    BreakoutConfig    `yaml:"breakout"`
	Annotations AnnotationsConfig `yaml:"annotations"`
	Whiteboard  WhiteboardConfig  `yaml:"whiteboard"`
}

// PollsConfig bounds polls per room.
type PollsConfig struct {
	Max        int `yaml:"max"`
	OptionsMax int `yaml:"options_max"`
}

// BreakoutConfig bounds breakout rooms.
type BreakoutConfig struct {
	Enabled    bool `yaml:"enabled"`
	MaxRooms   int  `yaml:"max_rooms"`
	MaxMinutes int  `yaml:"max_minutes"`
}

// AnnotationsConfig bounds the per-room annotation state.
type AnnotationsConfig struct {
	MaxShapes int `yaml:"max_shapes"`
	MaxTexts  int `yaml:"max_texts"`
}

// WhiteboardConfig bounds the whiteboard snapshot held by the hub.
type WhiteboardConfig struct {
	MaxObjects     int `yaml:"max_objects"`
	MaxObjectBytes int `yaml:"max_object_bytes"`
	// MaxBytes is the per-room budget for the whole snapshot.
	MaxBytes int `yaml:"max_bytes"`
}

// SignalingConfig is the WebSocket transport.
type SignalingConfig struct {
	PingInterval Duration `yaml:"ping_interval"`
	PongTimeout  Duration `yaml:"pong_timeout"`
	WriteTimeout Duration `yaml:"write_timeout"`
	// ResumeGrace keeps a dropped session resumable before room.peer.left.
	ResumeGrace   Duration    `yaml:"resume_grace"`
	OutboundQueue QueueConfig `yaml:"outbound_queue"`
	// MaxFrameBytes is the WebSocket read limit.
	MaxFrameBytes int `yaml:"max_frame_bytes"`
	MaxConnsPerIP int `yaml:"max_conns_per_ip"`
	// TicketBindIP binds a connect ticket to the client IP prefix.
	TicketBindIP bool `yaml:"ticket_bind_ip"`
	// Compression is disabled or no_context_takeover (permessage-deflate without context
	// takeover) ([02] 1.6).
	Compression string `yaml:"compression"`
	// AllowedOrigins are extra WebSocket Origin values (public_url and http.embed.origins are implicit).
	AllowedOrigins     []string `yaml:"allowed_origins"`
	AllowMissingOrigin bool     `yaml:"allow_missing_origin"`
}

// QueueConfig bounds a per-connection outbound queue by messages and bytes.
type QueueConfig struct {
	Messages int `yaml:"messages"`
	Bytes    int `yaml:"bytes"`
}

// RateLimitConfig is HTTP and WebSocket rate limiting.
type RateLimitConfig struct {
	HTTP HTTPRateLimits `yaml:"http"`
	WS   WSRateLimits   `yaml:"ws"`
}

// Rate is a token bucket: Max events per Window with a bucket of Burst ([01] 4.5).
type Rate struct {
	Max    int      `yaml:"max"`
	Window Duration `yaml:"window"`
	Burst  int      `yaml:"burst"`
}

// HTTPRateLimits are the per-IP limits by route class ([01] 4.5); static assets are not limited.
type HTTPRateLimits struct {
	// Login covers POST /login (host users). Legacy HOST_MAX_LOGIN_ATTEMPTS maps here.
	Login Rate `yaml:"login"`
	// ConnectToken covers POST /api/v1/session/connect-token.
	ConnectToken Rate `yaml:"connect_token"`
	// ServiceTokens covers /createRoomToken, /oidcPresenterToken and /oidcIdentity.
	ServiceTokens Rate `yaml:"service_tokens"`
	// API covers /api/v1 requests per API key and IP.
	API Rate `yaml:"api"`
	// GIF covers /api/v1/gif/*.
	GIF Rate `yaml:"gif"`
	// IsRoomActive covers POST /isRoomActive and /isWidgetRoomActive.
	IsRoomActive Rate `yaml:"is_room_active"`
	// Test covers the provider connectivity test of the AI gateway ([04]: 5/min per peer).
	Test Rate `yaml:"test"`
	// WSUpgrade covers WebSocket upgrades on /ws ([02] 1.1).
	WSUpgrade Rate `yaml:"ws_upgrade"`
}

// WSRateLimits are per-connection signaling budgets.
type WSRateLimits struct {
	BytesPerSecond  int      `yaml:"bytes_per_second"`
	BurstBytes      int      `yaml:"burst_bytes"`
	ViolationsMax   int      `yaml:"violations_max"`
	ViolationWindow Duration `yaml:"violation_window"`
}

// APIConfig is the public REST API.
type APIConfig struct {
	Enabled bool `yaml:"enabled"`
	// Keys are the accepted API keys (sent in the Authorization header, raw or Bearer).
	Keys APIKeys `yaml:"keys"`
	// KeySecret is the legacy single-key form. It is normalised to Keys[{name:"default"}]
	// at load time and is always empty in the Config returned by Load.
	KeySecret Secret `yaml:"key_secret"`
	// Disabled lists API endpoints/groups switched off.
	Disabled        []string `yaml:"disabled"`
	ShowActiveRooms bool     `yaml:"show_active_rooms"`
	// ActiveRoomsAuth is public or required (API key or session).
	ActiveRoomsAuth string `yaml:"active_rooms_auth"`
}

// WebhookConfig is the outbound signed webhook (join/disconnect events).
type WebhookConfig struct {
	Enabled bool   `yaml:"enabled"`
	URL     string `yaml:"url"`
	// Secret signs every delivery; required when enabled.
	Secret      Secret   `yaml:"secret"`
	Events      []string `yaml:"events"`
	Timeout     Duration `yaml:"timeout"`
	MaxAttempts int      `yaml:"max_attempts"`
	// QueueSize bounds pending deliveries (drop-oldest).
	QueueSize int `yaml:"queue_size"`
	Workers   int `yaml:"workers"`
	// AllowPrivateNetworks lets the receiver resolve to a private (RFC 1918 / ULA / loopback)
	// address. Off by default: the webhook URL is checked against SSRF on every attempt.
	// Link-local and cloud-metadata addresses are refused regardless.
	AllowPrivateNetworks bool `yaml:"allow_private_networks"`
}

// IntegrationsConfig is chat-platform slash commands.
type IntegrationsConfig struct {
	Slack      SlackConfig      `yaml:"slack"`
	Mattermost MattermostConfig `yaml:"mattermost"`
}

// SlackConfig is the Slack slash command.
type SlackConfig struct {
	Enabled       bool   `yaml:"enabled"`
	SigningSecret Secret `yaml:"signing_secret"`
}

// MattermostConfig is the Mattermost slash command.
type MattermostConfig struct {
	Enabled   bool     `yaml:"enabled"`
	ServerURL string   `yaml:"server_url"`
	Token     Secret   `yaml:"token"`
	Commands  []string `yaml:"commands"`
	// Secure requires HTTPS for the server URL.
	Secure bool `yaml:"secure"`
}

// NotifyConfig is operator notifications.
type NotifyConfig struct {
	Email EmailConfig `yaml:"email"`
}

// EmailConfig is the SMTP alert sent on the first join of a room.
type EmailConfig struct {
	Enabled bool       `yaml:"enabled"`
	SMTP    SMTPConfig `yaml:"smtp"`
	To      []string   `yaml:"to"`
}

// SMTPConfig is the mail server.
type SMTPConfig struct {
	Host     string `yaml:"host"`
	Port     int    `yaml:"port"`
	User     string `yaml:"user"`
	Password Secret `yaml:"password"`
	From     string `yaml:"from"`
}

// GIFConfig is the GIF search proxy; the provider key never reaches the browser.
type GIFConfig struct {
	Enabled       bool   `yaml:"enabled"`
	KlipyKey      Secret `yaml:"klipy_key"`
	Limit         int    `yaml:"limit"`
	ContentFilter string `yaml:"content_filter"`
}

// GeoIPConfig is the optional IP-to-location lookup used by notifications.
type GeoIPConfig struct {
	Enabled bool `yaml:"enabled"`
	// URLTemplate contains "{ip}".
	URLTemplate string   `yaml:"url_template"`
	Timeout     Duration `yaml:"timeout"`
	CacheTTL    Duration `yaml:"cache_ttl"`
}

// ObservabilityConfig is metrics and error reporting.
type ObservabilityConfig struct {
	Metrics MetricsConfig `yaml:"metrics"`
	Sentry  SentryConfig  `yaml:"sentry"`
}

// MetricsConfig is the Prometheus endpoint.
type MetricsConfig struct {
	Enabled bool `yaml:"enabled"`
	// Listen is a dedicated address; empty serves /metrics on the main listener.
	Listen string `yaml:"listen"`
	// Token is the bearer token required for scraping.
	Token Secret `yaml:"token"`
}

// SentryConfig is backend error reporting (P2).
type SentryConfig struct {
	Enabled          bool    `yaml:"enabled"`
	DSN              Secret  `yaml:"dsn"`
	TracesSampleRate float64 `yaml:"traces_sample_rate"`
	// Environment tags the events ("production" when empty after defaults).
	Environment string `yaml:"environment"`
	// BrowserDSN is the DSN of the web app's own error reporter (P6-T12), a different Sentry project from
	// DSN. It is public by design: GET /stats hands it to every browser, and the CSP opens connect-src for
	// its origin, only while it is set. Empty (the default) keeps the browser silent. It is independent of
	// Enabled and of the `sentry` build tag, and it never falls back to DSN. See BrowserReport.
	BrowserDSN string `yaml:"browser_dsn"`
}

// StatsConfig is the Umami analytics snippet (P2).
type StatsConfig struct {
	Enabled   bool   `yaml:"enabled"`
	Src       string `yaml:"src"`
	WebsiteID string `yaml:"website_id"`
}

// TunnelConfig is the ngrok tunnel for local demos (P2). Needs a binary built with -tags ngrok.
// Tunnel traffic reaches the server from the loopback address: add 127.0.0.1/32 to
// server.trusted_proxies (otherwise every client shares one address: one rate-limit bucket,
// ineffective signaling.ticket_bind_ip) and do not admit the loopback in http.ip_allow (it would
// admit everyone). Start-up warns about both. The public URL is never trusted automatically:
// set server.public_url by hand.
type TunnelConfig struct {
	Enabled   bool   `yaml:"enabled"`
	AuthToken Secret `yaml:"authtoken"`
}

// LinkConfig is an optional URL (survey after leaving, redirect after leaving).
type LinkConfig struct {
	Enabled bool   `yaml:"enabled"`
	URL     string `yaml:"url"`
}

// BrandConfig is white-label text and assets. Values are plain text; the server escapes them.
type BrandConfig struct {
	DefaultLanguage     string   `yaml:"default_language"`
	TranslationFallback string   `yaml:"translation_fallback"`
	App                 BrandApp `yaml:"app"`
	// OG, Site, About, AppSwitcher and Widget are open key/value sections.
	OG          StringMap  `yaml:"og"`
	Site        StringMap  `yaml:"site"`
	HTML        BrandHTML  `yaml:"html"`
	About       StringMap  `yaml:"about"`
	AppSwitcher StringMap  `yaml:"app_switcher"`
	Widget      StringMap  `yaml:"widget"`
	Pages       BrandPages `yaml:"pages"`
}

// BrandApp is the application identity.
type BrandApp struct {
	Name            string `yaml:"name"`
	Title           string `yaml:"title"`
	Description     string `yaml:"description"`
	JoinDescription string `yaml:"join_description"`
}

// BrandHTML controls server-side injection of brand data into index.html.
type BrandHTML struct {
	Injection bool `yaml:"injection"`
}

// BrandPages is per-page branding.
type BrandPages struct {
	WaitingRoom BrandWaitingRoom `yaml:"waiting_room"`
	WhoAreYou   StringMap        `yaml:"who_are_you"`
}

// BrandWaitingRoom is the waiting-room page.
type BrandWaitingRoom struct {
	MusicURL string `yaml:"music_url"`
}

// ThemesConfig is the colour presets selectable in the UI.
type ThemesConfig struct {
	// Default is the preset applied to first-time visitors ("dark", "light" or a preset name).
	Default string `yaml:"default"`
	// Presets maps a preset name to its design-token overrides ("--accent-primary": "#...").
	Presets map[string]StringMap `yaml:"presets"`
	// Custom overrides tokens for every preset.
	Custom StringMap `yaml:"custom"`
}

// ButtonsConfig is the UI feature flags (about 77), grouped as the room UI is
// laid out and sent to the browser in session.welcome.features and GET /buttons. Every
// group is a flag-name to bool map, matching [04] ButtonsResponse (object of objects
// of booleans); an absent flag takes the UI default.
type ButtonsConfig struct {
	Main       map[string]bool `yaml:"main"`
	Chat       map[string]bool `yaml:"chat"`
	Caption    map[string]bool `yaml:"caption"`
	Settings   map[string]bool `yaml:"settings"`
	Remote     map[string]bool `yaml:"remote"`
	Local      map[string]bool `yaml:"local"`
	Whiteboard map[string]bool `yaml:"whiteboard"`
	// AI is the Aedes group for the @ai controls; like every group it is an object of booleans
	// ([04] ButtonsResponse).
	AI map[string]bool `yaml:"ai"`
}
