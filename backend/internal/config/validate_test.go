package config

import (
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestValidateDefaultsWithSecretAreValid(t *testing.T) {
	if err := Validate(validConfig(t)); err != nil {
		t.Fatalf("defaults + secret must validate: %v", err)
	}
}

func TestValidateRules(t *testing.T) {
	good := randHex(t, 32)
	bcryptHash := "$2a$10$" + strings.Repeat("a", 53)
	cases := []struct {
		name   string
		mutate func(*Config)
		want   string // substring of the single expected error; "" = valid
	}{
		{"valid listen with host", func(c *Config) { c.Server.Listen = "127.0.0.1:3100" }, ""},
		{"listen without port", func(c *Config) { c.Server.Listen = "localhost" }, "server.listen"},
		{"listen with bad port", func(c *Config) { c.Server.Listen = ":99999" }, "server.listen"},
		{"public url relative", func(c *Config) { c.Server.PublicURL = "meet.example.com" }, "server.public_url"},
		{"public url with credentials", func(c *Config) { c.Server.PublicURL = "https://u:p@x.example.com" }, "server.public_url"},
		{"tls half set", func(c *Config) { c.Server.TLS.CertFile = "/c" }, "server.tls"},
		{"bad trusted proxy", func(c *Config) { c.Server.TrustedProxies = []string{"10.0.0.0/33"} }, "server.trusted_proxies[0]"},
		{"good trusted proxy", func(c *Config) { c.Server.TrustedProxies = []string{"10.0.0.0/8", "::1"} }, ""},
		{"shutdown timeout zero", func(c *Config) { c.Server.ShutdownTimeout = 0 }, "server.shutdown_timeout"},
		{"log level", func(c *Config) { c.Log.Level = "verbose" }, "log.level"},
		{"log format", func(c *Config) { c.Log.Format = "xml" }, "log.format"},
		{"cors origin with path", func(c *Config) { c.HTTP.CORS.Origins = []string{"https://a.example.com/x"} }, "http.cors.origins[0]"},
		{"cors wildcard ok", func(c *Config) { c.HTTP.CORS.Origins = []string{"*"} }, ""},
		{"embed wildcard refused", func(c *Config) { c.HTTP.Embed.Origins = []string{"*"} }, "http.embed.origins[0]"},
		{"ip allow bad", func(c *Config) { c.HTTP.IPAllow = []string{"not-an-ip"} }, "http.ip_allow[0]"},
		{"secret too short", func(c *Config) { c.Auth.Secret = Secret(randHex(t, 15)) }, "at least 32"},
		{"secret exactly 32 bytes", func(c *Config) { c.Auth.Secret = Secret(randHex(t, 16)) }, ""},
		{"secret missing", func(c *Config) { c.Auth.Secret = "" }, "auth.secret: required"},
		{"jwt ttl above max", func(c *Config) { c.Auth.JWT.TTL = Duration(30 * 24 * time.Hour) }, "auth.jwt.ttl"},
		{"jwt jwks not url", func(c *Config) { c.Auth.JWT.JWKSURL = "keys" }, "auth.jwt.jwks_url"},
		{"presenter empty", func(c *Config) { c.Auth.Presenters = []string{" "} }, "auth.presenters[0]"},
		{"host user ok", func(c *Config) { c.Auth.HostUsers = HostUsers{{Username: "alice", Password: "0e3f9a1c77d4"}} }, ""},
		{"host user bcrypt ok", func(c *Config) { c.Auth.HostUsers = HostUsers{{Username: "alice", Password: Secret(bcryptHash)}} }, ""},
		{"host user default credentials", func(c *Config) { c.Auth.HostUsers = HostUsers{{Username: "username", Password: "password"}} }, "default host credentials"},
		{"host user weak password", func(c *Config) { c.Auth.HostUsers = HostUsers{{Username: "alice", Password: "123456"}} }, "weak or default password"},
		{"host user password equals name", func(c *Config) { c.Auth.HostUsers = HostUsers{{Username: "alice", Password: "Alice"}} }, "weak or default password"},
		{"host user no password", func(c *Config) { c.Auth.HostUsers = HostUsers{{Username: "alice"}} }, "auth.host_users[0].password"},
		{"host user duplicate", func(c *Config) {
			c.Auth.HostUsers = HostUsers{{Username: "alice", Password: "0e3f9a1c77d4"}, {Username: "ALICE", Password: "9b7d02c4e1f6"}}
		}, "duplicate username"},
		{"host user bad glob", func(c *Config) {
			c.Auth.HostUsers = HostUsers{{Username: "a", Password: "0e3f9a1c77d4", AllowedRooms: []string{"[x"}}}
		}, "allowed_rooms[0]"},
		{"oidc missing fields", func(c *Config) { c.Auth.OIDC.Enabled = true }, "auth.oidc.issuer"},
		{"oidc scopes without openid", func(c *Config) {
			c.Auth.OIDC = OIDCConfig{Enabled: true, Issuer: "https://i.example.com", ClientID: "c", ClientSecret: Secret(good), RedirectURL: "https://a.example.com/cb", Scopes: []string{"email"}}
		}, "auth.oidc.scopes"},
		{"oidc complete", func(c *Config) {
			c.Auth.OIDC = OIDCConfig{Enabled: true, Issuer: "https://i.example.com", ClientID: "c", ClientSecret: Secret(good), RedirectURL: "https://a.example.com/cb", Scopes: []string{"openid"}}
		}, ""},
		{"host protected without users", func(c *Config) { c.Access.HostProtected = true }, "access.host_protected"},
		{"access unknown mode", func(c *Config) { c.Access.Default.Mode = []string{"magic"} }, "access.default.mode[0]"},
		{"access empty mode", func(c *Config) { c.Access.Default.Mode = nil }, "access.default.mode"},
		{"access rule without match", func(c *Config) { c.Access.Rules = []AccessRule{{Mode: []string{"open"}}} }, "access.rules[0].match"},
		{"access rule bad glob", func(c *Config) { c.Access.Rules = []AccessRule{{Match: "[x", Mode: []string{"open"}}} }, "access.rules[0].match: only '*' is a wildcard"},
		{"access rule question-mark glob", func(c *Config) { c.Access.Rules = []AccessRule{{Match: "room-?", Mode: []string{"open"}}} }, "access.rules[0].match: only '*' is a wildcard"},
		{"access rule backslash glob", func(c *Config) { c.Access.Rules = []AccessRule{{Match: `a\*`, Mode: []string{"open"}}} }, "access.rules[0].match: only '*' is a wildcard"},
		{"access rule star glob ok", func(c *Config) { c.Access.Rules = []AccessRule{{Match: "a*b*c", Mode: []string{"open"}}} }, ""},
		{"access default password mode", func(c *Config) { c.Access.Default.Mode = []string{"open", "password"} }, "access.default.mode: the password mode needs a password_hash"},
		{"access rule password mode needs a hash", func(c *Config) {
			c.Access.Rules = []AccessRule{{Match: "x*", Mode: []string{"password"}}}
		}, "access.rules[0].password_hash: required"},
		{"access rule plain-text password refused", func(c *Config) {
			c.Access.Rules = []AccessRule{{Match: "x*", Mode: []string{"password"}, PasswordHash: "hunter2-hunter2"}}
		}, "must be a bcrypt hash"},
		{"access rule bcrypt hash ok", func(c *Config) {
			c.Access.Rules = []AccessRule{{Match: "ops-*", Mode: []string{"password"}, PasswordHash: Secret(bcryptHash)}}
		}, ""},
		{"access rule bcrypt cost too low", func(c *Config) {
			c.Access.Rules = []AccessRule{{Match: "x", Mode: []string{"password"}, PasswordHash: Secret("$2a$04$" + strings.Repeat("a", 53))}}
		}, "bcrypt cost must be between 10 and 16"},
		{"access rule bcrypt cost too high", func(c *Config) {
			c.Access.Rules = []AccessRule{{Match: "x", Mode: []string{"password"}, PasswordHash: Secret("$2a$17$" + strings.Repeat("a", 53))}}
		}, "bcrypt cost must be between 10 and 16"},
		{"access rule bcrypt cost at the ceiling", func(c *Config) {
			c.Access.Rules = []AccessRule{{Match: "x", Mode: []string{"password"}, PasswordHash: Secret("$2a$16$" + strings.Repeat("a", 53))}}
		}, ""},
		{"access rule hash with wrong prefix", func(c *Config) {
			c.Access.Rules = []AccessRule{{Match: "x", Mode: []string{"password"}, PasswordHash: Secret("$2x$12$" + strings.Repeat("a", 53))}}
		}, "must be a bcrypt hash"},
		{"access rule oidc needs oidc", func(c *Config) { c.Access.Rules = []AccessRule{{Match: "x", Mode: []string{"oidc"}}} }, "oidc mode needs"},
		{"turn urls need secret", func(c *Config) { c.TURN.TURNURLs = []string{"turn:t.example.com:3478"} }, "turn.secret"},
		{"turn with secret", func(c *Config) {
			c.TURN.TURNURLs = []string{"turn:t.example.com:3478?transport=udp", "turns:t.example.com"}
			c.TURN.Secret = Secret(good)
		}, ""},
		{"turn url wrong scheme", func(c *Config) { c.TURN.TURNURLs = []string{"stun:t.example.com"}; c.TURN.Secret = Secret(good) }, "turn.turn_urls[0]"},
		{"stun url garbage", func(c *Config) { c.TURN.StunURLs = []string{"http://s.example.com"} }, "turn.stun_urls[0]"},
		{"stun ipv6", func(c *Config) { c.TURN.StunURLs = []string{"stun:[2001:db8::1]:3478"} }, ""},
		{"turn ttl below 5 minutes", func(c *Config) { c.TURN.CredentialTTL = Duration(4*time.Minute + 59*time.Second) }, "turn.credential_ttl"},
		{"turn ttl 5 minutes ok", func(c *Config) { c.TURN.CredentialTTL = Duration(5 * time.Minute) }, ""},
		{"turn ttl 24 hours ok", func(c *Config) { c.TURN.CredentialTTL = Duration(24 * time.Hour) }, ""},
		{"turn ttl above 24 hours", func(c *Config) { c.TURN.CredentialTTL = Duration(24*time.Hour + time.Second) }, "turn.credential_ttl"},
		{"polls options above 10", func(c *Config) { c.Room.Polls.OptionsMax = 11 }, "room.polls.options_max"},
		{"signaling compression unknown", func(c *Config) { c.Signaling.Compression = "true" }, "signaling.compression"},
		{"signaling compression no_context_takeover", func(c *Config) { c.Signaling.Compression = "no_context_takeover" }, ""},
		{"jwt audience empty", func(c *Config) { c.Auth.JWT.Audience = "" }, "auth.jwt.audience"},
		{"ratelimit burst zero", func(c *Config) { c.RateLimit.HTTP.ConnectToken.Burst = 0 }, "ratelimit.http.connect_token.burst"},
		{"ratelimit class gif", func(c *Config) { c.RateLimit.HTTP.GIF.Max = 0 }, "ratelimit.http.gif.max"},
		{"ratelimit class is_room_active", func(c *Config) { c.RateLimit.HTTP.IsRoomActive.Window = 0 }, "ratelimit.http.is_room_active.window"},
		{"ratelimit class ws_upgrade", func(c *Config) { c.RateLimit.HTTP.WSUpgrade.Burst = 0 }, "ratelimit.http.ws_upgrade.burst"},
		{"gif limit above 50", func(c *Config) { c.GIF.Limit = 51 }, "gif.limit"},
		{"ratelimit class test", func(c *Config) { c.RateLimit.HTTP.Test.Burst = 0 }, "ratelimit.http.test.burst"},
		{"geoip enabled needs a template", func(c *Config) { c.GeoIP.Enabled = true }, "geoip.url_template"},
		{"force relay without turn", func(c *Config) { c.TURN.ForceRelay = true }, "turn.force_relay"},
		{"max participants zero", func(c *Config) { c.Room.MaxParticipants = 0 }, "room.max_participants"},
		{"max participants at the ceiling", func(c *Config) { c.Room.MaxParticipants = MaxParticipantsCeiling }, ""},
		{"max participants above the ceiling", func(c *Config) { c.Room.MaxParticipants = MaxParticipantsCeiling + 1 }, "room.max_participants"},
		{"idle ttl zero", func(c *Config) { c.Room.IdleTTL = 0 }, "room.idle_ttl"},
		{"hub queue tiny", func(c *Config) { c.Room.HubQueue = 1 }, "room.hub_queue"},
		{"whiteboard object above budget", func(c *Config) { c.Room.Whiteboard.MaxObjectBytes = c.Room.Whiteboard.MaxBytes + 1 }, "room.whiteboard.max_object_bytes"},
		{"time limit above max duration", func(c *Config) {
			c.Room.TimeLimit = Duration(3 * time.Hour)
			c.Room.MaxDuration = Duration(time.Hour)
		}, "room.time_limit"},
		{"signaling ping zero", func(c *Config) { c.Signaling.PingInterval = 0 }, "signaling.ping_interval"},
		{"signaling frame too small", func(c *Config) { c.Signaling.MaxFrameBytes = 10 }, "signaling.max_frame_bytes"},
		{"signaling wildcard origin", func(c *Config) { c.Signaling.AllowedOrigins = []string{"*"} }, "signaling.allowed_origins[0]"},
		{"ratelimit max zero", func(c *Config) { c.RateLimit.HTTP.Login.Max = 0 }, "ratelimit.http.login.max"},
		{"ratelimit window zero", func(c *Config) { c.RateLimit.HTTP.API.Window = 0 }, "ratelimit.http.api.window"},
		{"api active rooms auth", func(c *Config) { c.API.ActiveRoomsAuth = "maybe" }, "api.active_rooms_auth"},
		{"api key name", func(c *Config) { c.API.Keys = APIKeys{{Name: "bad name", Key: Secret(good)}} }, "api.keys[0].name"},
		{"api key short or weak is not an error", func(c *Config) { c.API.Keys = APIKeys{{Name: "ci", Key: "test-key"}} }, ""},
		{"api key default refused", func(c *Config) { c.API.Keys = APIKeys{{Name: "ci", Key: "mirotalkp2p_default_secret"}} }, "api.keys[0].key: is a placeholder"},
		{"webhook enabled needs url and secret", func(c *Config) { c.Webhook.Enabled = true }, "webhook.url"},
		{"webhook ok", func(c *Config) {
			c.Webhook.Enabled = true
			c.Webhook.URL = "https://h.example.com/x"
			c.Webhook.Secret = Secret(good)
		}, ""},
		{"webhook url with credentials", func(c *Config) {
			c.Webhook.Enabled = true
			c.Webhook.URL = "https://u:p@h.example.com/x"
			c.Webhook.Secret = Secret(good)
		}, "webhook.url"},
		{"webhook unknown event", func(c *Config) { c.Webhook.Events = []string{"join", "peer.joined"} }, "webhook.events[1]"},
		{"webhook every known event", func(c *Config) {
			c.Webhook.Events = []string{"join", "disconnect", "room.created", "room.closed", "recording.started"}
		}, ""},
		{"webhook workers zero", func(c *Config) { c.Webhook.Workers = 0 }, "webhook.workers"},
		{"slack needs secret", func(c *Config) { c.Integrations.Slack.Enabled = true }, "integrations.slack.signing_secret"},
		{"mattermost needs url and token", func(c *Config) { c.Integrations.Mattermost.Enabled = true }, "integrations.mattermost.server_url"},
		{"mattermost secure needs https", func(c *Config) {
			c.Integrations.Mattermost = MattermostConfig{Enabled: true, ServerURL: "http://chat.example.com", Token: Secret(good), Secure: true}
		}, "must be https"},
		{"email needs host", func(c *Config) { c.Notify.Email.Enabled = true }, "notify.email.smtp.host"},
		{"email header injection", func(c *Config) {
			c.Notify.Email = EmailConfig{Enabled: true, SMTP: SMTPConfig{Host: "h", Port: 25, From: "a@example.com"}, To: []string{"b@example.com\r\nBcc: x@example.com"}}
		}, "invalid email address"},
		{"gif enabled needs key", func(c *Config) { c.GIF.Enabled = true }, "gif.klipy_key"},
		{"gif limit", func(c *Config) { c.GIF.Limit = 500 }, "gif.limit"},
		{"gif content filter outside the vocabulary", func(c *Config) { c.GIF.ContentFilter = "strict" }, "gif.content_filter: must be one of off, low, medium, high"},
		{"gif content filter with a separator", func(c *Config) { c.GIF.ContentFilter = "high,off" }, "gif.content_filter"},
		{"gif content filter empty", func(c *Config) { c.GIF.ContentFilter = "" }, "gif.content_filter: must not be empty"},
		{"gif content filter in capitals", func(c *Config) { c.GIF.ContentFilter = "MEDIUM" }, ""},
		{"gif content filter off", func(c *Config) { c.GIF.ContentFilter = "off" }, ""},
		{"geoip template without placeholder", func(c *Config) { c.GeoIP.Enabled = true; c.GeoIP.URLTemplate = "https://g.example.com/" }, "geoip.url_template"},
		{"geoip template ok", func(c *Config) { c.GeoIP.Enabled = true; c.GeoIP.URLTemplate = "https://g.example.com/{ip}" }, ""},
		{"metrics on main listener needs token", func(c *Config) { c.Observability.Metrics.Enabled = true }, "observability.metrics.token"},
		{"metrics on loopback needs none", func(c *Config) {
			c.Observability.Metrics.Enabled = true
			c.Observability.Metrics.Listen = "127.0.0.1:9100"
		}, ""},
		{"metrics on public address needs token", func(c *Config) {
			c.Observability.Metrics.Enabled = true
			c.Observability.Metrics.Listen = "0.0.0.0:9100"
		}, "observability.metrics.token"},
		{"sentry enabled needs dsn", func(c *Config) { c.Observability.Sentry.Enabled = true }, "observability.sentry.dsn"},
		{"sentry rate", func(c *Config) { c.Observability.Sentry.TracesSampleRate = 2 }, "traces_sample_rate"},
		{"survey needs url", func(c *Config) { c.Survey.Enabled = true }, "survey.url"},
		{"redirect needs url", func(c *Config) { c.Redirect.Enabled = true }, "redirect.url"},
		{"stats needs src", func(c *Config) { c.Stats.Enabled = true }, "stats.src"},
		{"tunnel needs token", func(c *Config) { c.Tunnel.Enabled = true }, "tunnel.authtoken"},
		{"brand language", func(c *Config) { c.Brand.DefaultLanguage = "english please" }, "brand.default_language"},
		{"waiting room music url", func(c *Config) { c.Brand.Pages.WaitingRoom.MusicURL = "song.mp3" }, "music_url"},
		// Placeholders are refused wherever a Secret lives.
		{"placeholder turn secret", func(c *Config) {
			c.TURN.TURNURLs = []string{"turn:t.example.com"}
			c.TURN.Secret = "changeme-changeme-changeme-changeme"
		}, "turn.secret: is a placeholder"},
		{"placeholder api key", func(c *Config) {
			c.API.Keys = APIKeys{{Name: "x", Key: "mirotalkp2p_default_secret"}}
		}, "api.keys[0].key: is a placeholder"},
		{"placeholder openai key in gif slot", func(c *Config) { c.GIF.KlipyKey = "YourOpenAiApiKey" }, "gif.klipy_key: is a placeholder"},
		{"placeholder in a list element", func(c *Config) {
			c.Access.Rules = []AccessRule{{Match: "x", Mode: []string{"password"}, PasswordHash: "ChangeMe"}}
		}, "access.rules[0].password_hash: is a placeholder"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := validConfig(t)
			tc.mutate(c)
			errs, _ := validate(c)
			if tc.want == "" {
				if len(errs) != 0 {
					t.Fatalf("unexpected errors: %v", errs)
				}
				return
			}
			if len(errs) == 0 {
				t.Fatalf("no error, want %q", tc.want)
			}
			found := false
			for _, e := range errs {
				found = found || strings.Contains(e.Error(), tc.want)
			}
			if !found {
				t.Fatalf("want an error containing %q, got %v", tc.want, errs)
			}
		})
	}
}

func TestValidateSecretStrength(t *testing.T) {
	random := randHex(t, 32)
	cases := []struct {
		name   string
		secret string
		want   string // "" = accepted
	}{
		{"random hex", random, ""},
		{"random base64-ish", "Zk3pQ9vXw2LrT7mYb5NcA8dFgH1jKs4U", ""},
		{"long passphrase", "correct horse battery staple, then a few more words", ""},
		{"31 bytes", random[:31], "at least 32"},
		{"empty", "", "at least 32"},
		{"short non-placeholder", "hunter2hunter2", "at least 32"},
		{"all same byte", strings.Repeat("a", 40), "entropy"},
		{"two symbols", strings.Repeat("ab", 20), "entropy"},
		{"eight symbols", strings.Repeat("abcdefgh", 5), "entropy"},
		{"eight symbols shuffled, 48 chars", "hbgdafecgbhdeafchdbgfaecbgdhaefcbdhagecfhgbadecf", "entropy"},
		{"4 repeated 8-symbol blocks", "aaaabbbbccccddddeeeeffffgggghhhh", "entropy"},
		{"sequential", "abcdefghijklmnopqrstuvwxyz012345", "sequential"},
		{"digits ascending", "01234567890123456789012345678901234567890", "sequential"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := weakness(tc.secret, 32)
			switch {
			case tc.want == "" && got != "":
				t.Fatalf("refused: %s", got)
			case tc.want != "" && !strings.Contains(got, tc.want):
				t.Fatalf("got %q, want substring %q", got, tc.want)
			}
		})
	}
	for range 300 {
		if msg := weakness(randHex(t, 32), 32); msg != "" {
			t.Fatalf("a random 64-char hex secret was refused: %s", msg)
		}
		if msg := weakness(randHex(t, 24), 32); msg != "" && !strings.Contains(msg, "entropy") {
			t.Fatalf("unexpected reason: %s", msg)
		}
	}
	// 32-char hex strings (16 random bytes) are the shortest accepted: the heuristic
	// refuses a tiny fraction of them (about 1 in 15000); the fraction must stay tiny.
	refused := 0
	for range 2000 {
		if weakness(randHex(t, 16), 32) != "" {
			refused++
		}
	}
	if refused > 20 {
		t.Fatalf("%d of 2000 random 32-char hex secrets refused", refused)
	}
}

func TestValidatePlaceholders(t *testing.T) {
	for _, p := range []string{
		"changeme", "ChangeMe", "CHANGEME-and-more-text", "mirotalkp2p_default_secret", "MiroTalkP2P_Default_Secret",
		"YourOpenAiApiKey", "youropenaiapikey", "my-default_secret-value", "mirotalk_jwt_secret", "MiroTalkSFU_jwt_secret",
	} {
		if !isPlaceholder(p) {
			t.Errorf("%q must count as a placeholder", p)
		}
	}
	for _, ok := range []string{randHex(t, 32), "correct horse battery staple"} {
		if isPlaceholder(ok) {
			t.Errorf("%q wrongly counts as a placeholder", ok)
		}
	}
	// auth.secret long enough but a placeholder: refused with the placeholder message.
	c := validConfig(t)
	c.Auth.Secret = "ChangeMe-ChangeMe-ChangeMe-ChangeMe-ChangeMe"
	errs, _ := validate(c)
	if len(errs) == 0 || !strings.Contains(errs[len(errs)-1].Error(), "auth.secret: is a placeholder") {
		t.Fatalf("got %v", errs)
	}
}

func TestValidateCollectsAllErrors(t *testing.T) {
	c := Default() // no secret
	c.Server.Listen = "nowhere"
	c.Log.Level = "loud"
	c.Room.MaxParticipants = 0
	c.Signaling.PingInterval = 0
	c.Webhook.Enabled = true
	c.Auth.HostUsers = HostUsers{{Username: "username", Password: "password"}}
	err := Validate(c)
	var e *Error
	if !errors.As(err, &e) || len(e.Errs) < 7 {
		t.Fatalf("want at least 7 errors, got %v", err)
	}
	for _, want := range []string{"auth.secret", "server.listen", "log.level", "room.max_participants", "signaling.ping_interval", "webhook.url", "webhook.secret", "default host credentials"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("missing error for %s", want)
		}
	}
}

func TestValidateWarnings(t *testing.T) {
	c := validConfig(t)
	c.Room.MaxParticipants = 12
	_, warns := validate(c)
	if !hasWarning(warns, LevelWarn, "room.max_participants", "full-mesh") {
		t.Errorf("no mesh warning above 8 participants: %v", warns)
	}
	c = validConfig(t)
	_, warns = validate(c)
	if !hasWarning(warns, LevelInfo, "api.keys", "no API key") {
		t.Errorf("enabled API without keys must be reported: %v", warns)
	}
}

func TestValidateErrorsNeverEchoSecretValues(t *testing.T) {
	weak := "SENTINEL-weak-secret-value"
	c := Default()
	c.Auth.Secret = Secret(weak)
	c.TURN.TURNURLs = []string{"turn:t.example.com"}
	c.TURN.Secret = Secret(weak)
	c.Webhook = WebhookConfig{Enabled: true, URL: "https://h.example.com", Secret: Secret(weak), Events: []string{"join"}, Timeout: Duration(time.Second), MaxAttempts: 1, QueueSize: 1, Workers: 1}
	c.API.Keys = APIKeys{{Name: "k", Key: Secret(weak)}}
	c.Auth.HostUsers = HostUsers{{Username: "u", Password: "password"}}
	err := Validate(c)
	if err == nil {
		t.Fatal("expected errors")
	}
	if strings.Contains(err.Error(), "SENTINEL") || strings.Contains(err.Error(), "password\"") {
		t.Fatalf("a message echoes a secret value:\n%v", err)
	}
}

func TestValidateWeakAPIKeysWarn(t *testing.T) {
	c := validConfig(t)
	c.API.Keys = APIKeys{{Name: "dev", Key: "test-key"}, {Name: "ok", Key: Secret(randHex(t, 24))}}
	errs, warns := validate(c)
	if len(errs) != 0 {
		t.Fatalf("a short API key must not be an error: %v", errs)
	}
	if !hasWarning(warns, LevelWarn, "api.keys[0].key", "at least 16") {
		t.Errorf("no warning for the short key: %v", warns)
	}
	if hasWarning(warns, LevelWarn, "api.keys[1].key", "") {
		t.Errorf("a strong key must not warn: %v", warns)
	}
	for _, w := range warns {
		if strings.Contains(w.String(), "test-key") {
			t.Errorf("warning echoes the key: %s", w)
		}
	}
}

func TestValidateButtonsShapeMatchesButtonsResponse(t *testing.T) {
	// [04] ButtonsResponse: an object of groups, each an object of booleans.
	typ := reflect.TypeOf(ButtonsConfig{})
	for i := range typ.NumField() {
		f := typ.Field(i)
		if f.Type != reflect.TypeOf(map[string]bool{}) {
			t.Errorf("buttons.%s is %s, want map[string]bool", yamlName(f), f.Type)
		}
	}
	for _, g := range []string{"main", "chat", "caption", "settings", "remote", "local", "whiteboard", "ai"} {
		found := false
		for i := range typ.NumField() {
			found = found || yamlName(typ.Field(i)) == g
		}
		if !found {
			t.Errorf("buttons group %q missing", g)
		}
	}
}

// The ceiling of room.max_participants is the number that backend/internal/room/joined_budget_test.go measures
// (the worst-case room.joined of that many members must still fit the outbound frame): raising the one without
// the other is a mistake, so the constant is pinned here and named in the test of the room package.
func TestRoomMaxParticipantsCeilingMatchesTheJoinedBudget(t *testing.T) {
	if MaxParticipantsCeiling != 64 {
		t.Fatalf("MaxParticipantsCeiling = %d: the room.joined budget test measures 64 members; re-measure it (TestRoomJoinedWorstCaseStaysUnderTheOutboundLimit) before changing this", MaxParticipantsCeiling)
	}
	for _, n := range []int{MaxParticipantsCeiling, MaxParticipantsCeiling + 1} {
		c := validConfig(t)
		c.Room.MaxParticipants = n
		err := Validate(c)
		if (n > MaxParticipantsCeiling) != (err != nil) {
			t.Fatalf("room.max_participants %d: err = %v", n, err)
		}
	}
}

// Values that 1.13.0 accepted still start the server: the polls and whiteboard keys keep their wide ranges and the hub
// brings a larger value back to the quota of the protocol.
func TestValidateKeepsTheRangesOfTheQuotaKeys(t *testing.T) {
	c := validConfig(t)
	c.Room.Polls.Max = 1000
	c.Room.Whiteboard = WhiteboardConfig{MaxObjects: 10000, MaxObjectBytes: 1 << 20, MaxBytes: 64 << 20}
	if err := Validate(c); err != nil {
		t.Fatalf("a configuration valid in 1.13.0 must still load: %v", err)
	}
}

// A shutdown timeout under the point where the hubs cannot wait the flush warns, and still loads.
func TestValidateWarnsOnAShortShutdownTimeout(t *testing.T) {
	for _, tc := range []struct {
		d    time.Duration
		warn bool
	}{{ShutdownTimeoutFullFlush - time.Millisecond, true}, {ShutdownTimeoutFullFlush, false}, {10 * time.Second, false}} {
		c := validConfig(t)
		c.Server.ShutdownTimeout = Duration(tc.d)
		errs, warns := validate(c)
		if len(errs) != 0 {
			t.Fatalf("%v: errors %v", tc.d, errs)
		}
		if got := hasWarning(warns, LevelWarn, "server.shutdown_timeout", "shortened"); got != tc.warn {
			t.Errorf("shutdown_timeout %v: warning = %v, want %v", tc.d, got, tc.warn)
		}
	}
}
