package config

import "time"

// Default returns the built-in configuration: the lowest-precedence layer of
// Load. It is valid except for the keys that have no safe default (auth.secret).
//
// Every value that a specification states cites its section; TestLoadDefaultsFollowSpec
// pins them. Where the specifications are silent the default is the conservative one (off,
// empty, no third party contacted). The remaining values below are the ones with no spec
// default that stay non-conservative on purpose, each with its reason:
//
//	log.level, log.format      info / json: structured slog is the project standard (CLAUDE.md)
//	http.compression           on: [01] 7.2 (ops: response compression parity)
//	room.expose_client_info,
//	room.breakout.enabled      on: parity-matrix features that contact no third party and expose nothing beyond the room
//	room.ban_enabled           on: bans are a P0 moderation feature ([01] 7.1), bans_max 500 is spec'd
//	room.max_active_rooms      0 = unlimited: a cap needs an operator decision
//	room.whiteboard.max_objects 5000: the protocol quota of [02] 1.5 (WbObjectsMax); the spec'd 16 MiB per-room byte budget is enforced by the hub separately
//	api.enabled                on: P1-T17 verifies the API with the dev key
//	webhook.events             join, disconnect: the payloads kept compatible ([04])
//	geoip.timeout, cache_ttl   3 s / 24 h: lookups never block a join ([01] 3.x)
//	notify.email.smtp.port     587 (mail submission)
//	brand.*, themes.default    en / Aedes / dark: dark-first brand, English i18n source ([Brand])
func Default() *Config {
	return &Config{
		Server: ServerConfig{
			Listen:          ":3000",                    // [05] 1.5, Appendix C
			ShutdownTimeout: Duration(10 * time.Second), // [01] 3.9: hard exit at t+10 s
		},
		Log: LogConfig{
			Level:  "info",
			Format: "json",
		},
		HTTP: HTTPConfig{
			Compression: true,
		},
		Observability: ObservabilityConfig{
			Sentry: SentryConfig{Environment: "production"}, // P6-T11: Sentry environment tag
		},
		Auth: AuthConfig{
			JWT:   JWTConfig{Audience: "aedes", TTL: Duration(time.Hour)}, // [01] 4.1, 4.3
			Token: TokenConfig{MaxTTL: Duration(7 * 24 * time.Hour)},
			OIDC:  OIDCConfig{Scopes: []string{"openid", "profile", "email"}},
		},
		Access: AccessConfig{
			AllowCreateForAuthUsers: true, // [01] 4.2: an OIDC principal may create a room under host_protected
			Default:                 AccessDefault{Mode: []string{"open"}},
		},
		TURN: TURNConfig{
			// Empty on purpose: no third party is contacted unless the operator lists a STUN server.
			CredentialTTL: Duration(12 * time.Hour), // [01] 4.4
		},
		Room: RoomConfig{
			MaxParticipants:      8,
			UniqueNames:          true,
			IdleTTL:              Duration(time.Minute),
			ReaperInterval:       Duration(15 * time.Second),
			FirstJoinerPresenter: true,
			HostReelection:       true,
			BansMax:              500,
			BanEnabled:           true,
			ExposeClientInfo:     true, // [02] PeerInfo.Client (omitted only when false); parity P1 "Peer info (OS/browser)"
			HubQueue:             1024,
			Polls:                PollsConfig{Max: 20, OptionsMax: 10},                         // [02] 5.15
			Breakout:             BreakoutConfig{Enabled: true, MaxRooms: 20, MaxMinutes: 240}, // [01] 6.3; [02] session.welcome example: features.breakout true, limits.breakoutMaxRooms 20
			Annotations:          AnnotationsConfig{MaxShapes: 500, MaxTexts: 200},
			Whiteboard: WhiteboardConfig{
				MaxObjects:     5000,
				MaxObjectBytes: 512 << 10,
				MaxBytes:       16 << 20,
			},
		},
		Signaling: SignalingConfig{
			Compression:   "disabled", // [02] 1.6
			PingInterval:  Duration(15 * time.Second),
			PongTimeout:   Duration(10 * time.Second),
			WriteTimeout:  Duration(10 * time.Second),
			ResumeGrace:   Duration(30 * time.Second),
			OutboundQueue: QueueConfig{Messages: 512, Bytes: 4 << 20},
			MaxFrameBytes: 1_064_960,
			MaxConnsPerIP: 20,
			TicketBindIP:  true,
		},
		RateLimit: RateLimitConfig{
			HTTP: HTTPRateLimits{
				// [01] 4.5; [04] for connect-token (20/min, burst 10) and the test bucket (5/min).
				Login:         Rate{Max: 5, Window: Duration(time.Minute), Burst: 5},
				ConnectToken:  Rate{Max: 20, Window: Duration(time.Minute), Burst: 10},
				ServiceTokens: Rate{Max: 10, Window: Duration(time.Minute), Burst: 10},
				API:           Rate{Max: 60, Window: Duration(time.Minute), Burst: 60},
				GIF:           Rate{Max: 30, Window: Duration(time.Minute), Burst: 30},
				IsRoomActive:  Rate{Max: 30, Window: Duration(time.Minute), Burst: 30},
				Test:          Rate{Max: 5, Window: Duration(time.Minute), Burst: 5},
				WSUpgrade:     Rate{Max: 30, Window: Duration(time.Minute), Burst: 10}, // [02] 1.1
			},
			WS: WSRateLimits{
				BytesPerSecond:  512 << 10,
				BurstBytes:      8 << 20,
				ViolationsMax:   100,
				ViolationWindow: Duration(time.Minute),
			},
		},
		API: APIConfig{
			Enabled:         true,
			Disabled:        []string{"token", "meetings"}, // [01] 4.5, [04]
			ActiveRoomsAuth: "public",
		},
		Webhook: WebhookConfig{
			Events:      []string{"join", "disconnect"},
			Timeout:     Duration(5 * time.Second), // [04] webhook delivery: per-attempt timeout 5 s
			MaxAttempts: 6,
			QueueSize:   1000,
			Workers:     4,
		},
		Integrations: IntegrationsConfig{
			Mattermost: MattermostConfig{Secure: true},
		},
		Notify: NotifyConfig{
			Email: EmailConfig{SMTP: SMTPConfig{Port: 587}},
		},
		AI: defaultAI(), // [03] 2.2; off, no provider
		GIF: GIFConfig{
			Limit:         24,     // [04] GifLimit default 24, max 50
			ContentFilter: "high", // [04] /api/v1/gif/search: default high
		},
		GeoIP: GeoIPConfig{
			Timeout:  Duration(3 * time.Second),
			CacheTTL: Duration(24 * time.Hour),
		},
		Brand: BrandConfig{
			DefaultLanguage: "en",
			App:             BrandApp{Name: "Aedes"},
			HTML:            BrandHTML{Injection: true},
		},
		Themes: ThemesConfig{Default: "dark"},
	}
}
