package config

import (
	"bufio"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// legacyOnly runs just the legacy MiroTalk mapping (no validation) on the defaults.
func legacyOnly(t *testing.T, explicit []string, env ...string) (*Config, []Warning, []error) {
	t.Helper()
	s := &state{cfg: Default(), env: parseEnv(env), explicit: map[string]bool{}}
	for _, p := range explicit {
		s.explicit[p] = true
	}
	s.applyLegacy()
	return s.cfg, s.warns, s.errs
}

type legacyCase struct {
	key   string   // MiroTalk variable (also the subtest name)
	env   []string // all variables to set; defaults to KEY=value
	check func(*Config) any
	want  any
	level Level  // level of the report for key: WARN when applied, INFO when ignored
	note  string // substring of the report message
}

func list(v ...string) []string { return v }

// legacyCases has one entry per mapped MiroTalk key. TestLegacyEnvTable fails if a
// rule of legacyRules or an AI key has no entry, so a new mapping cannot ship untested.
func legacyCases() []legacyCase {
	sec := strings.Repeat("a1b2", 10)
	cases := []legacyCase{
		{key: "HOST", env: list("HOST=0.0.0.0"), check: func(c *Config) any { return c.Server.Listen }, want: "0.0.0.0:3000", level: LevelWarn},
		{key: "PORT", env: list("PORT=3010"), check: func(c *Config) any { return c.Server.Listen }, want: ":3010", level: LevelWarn},
		{key: "TRUST_PROXY", env: list("TRUST_PROXY=true"), check: func(c *Config) any { return c.Server.TrustedProxies }, want: rfc1918, level: LevelWarn},
		{key: "NODE_ENV", env: list("NODE_ENV=production"), level: LevelInfo, note: "ignored"},
		{key: "TZ", env: list("TZ=Europe/Rome"), level: LevelInfo, note: "ignored"},
		{key: "LOGS_DEBUG", env: list("LOGS_DEBUG=true"), check: func(c *Config) any { return c.Log.Level }, want: "debug", level: LevelWarn},
		{key: "LOGS_COLORS", env: list("LOGS_COLORS=true"), level: LevelInfo, note: "ignored"},
		{key: "LOGS_JSON", env: list("LOGS_JSON=false"), check: func(c *Config) any { return c.Log.Format }, want: "text", level: LevelWarn},
		{key: "LOGS_JSON_PRETTY", env: list("LOGS_JSON_PRETTY=true"), level: LevelInfo, note: "ignored"},
		{key: "JWT_KEY", env: list("JWT_KEY=" + sec), check: func(c *Config) any { return c.Auth.Secret.Reveal() }, want: sec, level: LevelWarn},
		{key: "JWT_EXP", env: list("JWT_EXP=2h"), check: func(c *Config) any { return c.Auth.JWT.TTL.Std() }, want: 2 * time.Hour, level: LevelWarn},
		{key: "SESSION_SECRET", env: list("SESSION_SECRET=whatever"), level: LevelInfo, note: "HKDF"},
		{key: "CORS_ORIGIN", env: list("CORS_ORIGIN=https://a.example.com, https://b.example.com"), check: func(c *Config) any { return c.HTTP.CORS.Origins }, want: []string{"https://a.example.com", "https://b.example.com"}, level: LevelWarn},
		{key: "CORS_METHODS", env: list("CORS_METHODS=GET,POST"), level: LevelInfo, note: "ignored"},
		{key: "ALLOWED_EMBED_ORIGINS", env: list("ALLOWED_EMBED_ORIGINS=https://e.example.com"), check: func(c *Config) any { return c.HTTP.Embed.Origins }, want: []string{"https://e.example.com"}, level: LevelWarn},
		{key: "IP_WHITELIST_ENABLED", env: list("IP_WHITELIST_ENABLED=true"), level: LevelInfo, note: "ignored"},
		{key: "IP_WHITELIST_ALLOWED", env: list("IP_WHITELIST_ENABLED=true", "IP_WHITELIST_ALLOWED=192.0.2.1,10.0.0.0/8"), check: func(c *Config) any { return c.HTTP.IPAllow }, want: []string{"192.0.2.1", "10.0.0.0/8"}, level: LevelWarn},
		{key: "IP_WHITELIST_ALLOW_UNTRUSTED_PROXY", env: list("IP_WHITELIST_ALLOW_UNTRUSTED_PROXY=true"), level: LevelWarn, note: "ignored"},
		{key: "HOST_PROTECTED", env: list("HOST_PROTECTED=true"), check: func(c *Config) any { return c.Access.HostProtected }, want: true, level: LevelWarn},
		{key: "HOST_USER_AUTH", env: list("HOST_USER_AUTH=true"), check: func(c *Config) any { return c.Access.UserAuth }, want: true, level: LevelWarn},
		{key: "HOST_USERS", env: list("HOST_USERS=alice:pw1:Alice:r1|r2"), check: func(c *Config) any { return c.Auth.HostUsers[0].AllowedRooms }, want: []string{"r1", "r2"}, level: LevelWarn},
		{key: "HOST_MAX_LOGIN_ATTEMPTS", env: list("HOST_MAX_LOGIN_ATTEMPTS=9"), check: func(c *Config) any { return [2]int{c.RateLimit.HTTP.Login.Max, c.RateLimit.HTTP.Login.Burst} }, want: [2]int{9, 9}, level: LevelWarn},
		{key: "HOST_MIN_LOGIN_BLOCK_TIME", env: list("HOST_MIN_LOGIN_BLOCK_TIME=20"), check: func(c *Config) any { return c.RateLimit.HTTP.Login.Window.Std() }, want: 20 * time.Minute, level: LevelWarn},
		{key: "CREATE_ROOM_TOKEN_RATE_LIMIT_MAX", env: list("CREATE_ROOM_TOKEN_RATE_LIMIT_MAX=4"), check: func(c *Config) any {
			return [2]int{c.RateLimit.HTTP.ServiceTokens.Max, c.RateLimit.HTTP.ServiceTokens.Burst}
		}, want: [2]int{4, 4}, level: LevelWarn},
		{key: "CREATE_ROOM_TOKEN_RATE_LIMIT_WINDOW_MINUTES", env: list("CREATE_ROOM_TOKEN_RATE_LIMIT_WINDOW_MINUTES=2"), check: func(c *Config) any { return c.RateLimit.HTTP.ServiceTokens.Window.Std() }, want: 2 * time.Minute, level: LevelWarn},
		{key: "PRESENTERS", env: list("PRESENTERS=a@example.com, b@example.com"), check: func(c *Config) any { return c.Auth.Presenters }, want: []string{"a@example.com", "b@example.com"}, level: LevelWarn},
		{key: "OIDC_AUTH_REQUIRED", env: list("OIDC_AUTH_REQUIRED=true"), check: func(c *Config) any { return c.Auth.OIDC.Required }, want: true, level: LevelWarn},
		{key: "OIDC_LOCK_USERNAME", env: list("OIDC_LOCK_USERNAME=true"), check: func(c *Config) any { return c.Auth.OIDC.LockName }, want: true, level: LevelWarn},
		{key: "OIDC_ALLOW_ROOMS_CREATION_FOR_AUTH_USERS", env: list("OIDC_ALLOW_ROOMS_CREATION_FOR_AUTH_USERS=true"), check: func(c *Config) any { return c.Access.AllowCreateForAuthUsers }, want: true, level: LevelWarn},
		{key: "OIDC_ALLOW_ROOMS_CREATION_FOR_AUTH_USERS", env: list("OIDC_ALLOW_ROOMS_CREATION_FOR_AUTH_USERS=false"), check: func(c *Config) any { return c.Access.AllowCreateForAuthUsers }, want: false, level: LevelWarn},
		{key: "STUN_SERVER_ENABLED", env: list("STUN_SERVER_ENABLED=false"), check: func(c *Config) any { return len(c.TURN.StunURLs) }, want: 0, level: LevelWarn},
		{key: "STUN_SERVER_URL", env: list("STUN_SERVER_URL=stun:s.example.com:3478"), check: func(c *Config) any { return c.TURN.StunURLs }, want: []string{"stun:s.example.com:3478"}, level: LevelWarn},
		{key: "TURN_SERVER_ENABLED", env: list("TURN_SERVER_ENABLED=true"), level: LevelInfo, note: "ignored"},
		{key: "TURN_SERVER_USERNAME", env: list("TURN_SERVER_USERNAME=turnuser"), level: LevelInfo, note: "not applied"},
		{key: "TURN_SERVER_CREDENTIAL", env: list("TURN_SERVER_CREDENTIAL=turn-credential-1"), level: LevelInfo, note: "not applied"},
		{key: "TURN_SERVER_URL", env: list("TURN_SERVER_ENABLED=true", "TURN_SERVER_URL=turn:t.example.com:3478"), check: func(c *Config) any { return c.TURN.TURNURLs }, want: []string{"turn:t.example.com:3478"}, level: LevelWarn},
		{key: "ROOM_MAX_PARTICIPANTS", env: list("ROOM_MAX_PARTICIPANTS=5"), check: func(c *Config) any { return c.Room.MaxParticipants }, want: 5, level: LevelWarn},
		{key: "BREAKOUT_ROOMS_ENABLED", env: list("BREAKOUT_ROOMS_ENABLED=false"), check: func(c *Config) any { return c.Room.Breakout.Enabled }, want: false, level: LevelWarn},
		{key: "LOBBY_ENABLED", env: list("LOBBY_ENABLED=true"), check: func(c *Config) any { return c.Room.LobbyDefault }, want: true, level: LevelWarn},
		{key: "ROOM_BAN_ENABLED", env: list("ROOM_BAN_ENABLED=false"), check: func(c *Config) any { return c.Room.BanEnabled }, want: false, level: LevelWarn},
		{key: "CUSTOM_NOISE_SUPPRESSION_ENABLED", env: list("CUSTOM_NOISE_SUPPRESSION_ENABLED=false"), check: func(c *Config) any { return c.Buttons.Settings["noise_suppression"] }, want: false, level: LevelWarn},
		{key: "CUSTOM_NOISE_SUPPRESSION_DEFAULT", env: list("CUSTOM_NOISE_SUPPRESSION_DEFAULT=true"), check: func(c *Config) any { return c.Room.NoiseSuppressionDefault }, want: true, level: LevelWarn},
		{key: "SURVEY_ENABLED", env: list("SURVEY_ENABLED=true"), check: func(c *Config) any { return c.Survey.Enabled }, want: true, level: LevelWarn},
		{key: "SURVEY_URL", env: list("SURVEY_URL=https://s.example.com"), check: func(c *Config) any { return c.Survey.URL }, want: "https://s.example.com", level: LevelWarn},
		{key: "REDIRECT_ENABLED", env: list("REDIRECT_ENABLED=true"), check: func(c *Config) any { return c.Redirect.Enabled }, want: true, level: LevelWarn},
		{key: "REDIRECT_URL", env: list("REDIRECT_URL=https://r.example.com"), check: func(c *Config) any { return c.Redirect.URL }, want: "https://r.example.com", level: LevelWarn},
		{key: "API_KEY_SECRET", env: list("API_KEY_SECRET=" + sec), check: func(c *Config) any { return c.API.KeySecret.Reveal() }, want: sec, level: LevelWarn},
		{key: "API_DISABLED", env: list(`API_DISABLED=["meetings","join"]`), check: func(c *Config) any { return c.API.Disabled }, want: []string{"meetings", "join"}, level: LevelWarn},
		{key: "SHOW_ACTIVE_ROOMS", env: list("SHOW_ACTIVE_ROOMS=true"), check: func(c *Config) any { return c.API.ShowActiveRooms }, want: true, level: LevelWarn},
		{key: "WEBHOOK_ENABLED", env: list("WEBHOOK_ENABLED=true"), check: func(c *Config) any { return c.Webhook.Enabled }, want: true, level: LevelWarn},
		{key: "WEBHOOK_URL", env: list("WEBHOOK_URL=https://h.example.com"), check: func(c *Config) any { return c.Webhook.URL }, want: "https://h.example.com", level: LevelWarn},
		{key: "NGROK_ENABLED", env: list("NGROK_ENABLED=true"), check: func(c *Config) any { return c.Tunnel.Enabled }, want: true, level: LevelWarn},
		{key: "NGROK_AUTH_TOKEN", env: list("NGROK_AUTH_TOKEN=tok-123"), check: func(c *Config) any { return c.Tunnel.AuthToken.Reveal() }, want: "tok-123", level: LevelWarn},
		{key: "SLACK_ENABLED", env: list("SLACK_ENABLED=true"), check: func(c *Config) any { return c.Integrations.Slack.Enabled }, want: true, level: LevelWarn},
		{key: "SLACK_SIGNING_SECRET", env: list("SLACK_SIGNING_SECRET=sig-123"), check: func(c *Config) any { return c.Integrations.Slack.SigningSecret.Reveal() }, want: "sig-123", level: LevelWarn},
		{key: "KLIPY_API_ENABLED", env: list("KLIPY_API_ENABLED=true"), check: func(c *Config) any { return c.GIF.Enabled }, want: true, level: LevelWarn},
		{key: "KLIPY_API_KEY", env: list("KLIPY_API_KEY=k-123"), check: func(c *Config) any { return c.GIF.KlipyKey.Reveal() }, want: "k-123", level: LevelWarn},
		{key: "KLIPY_CONTENT_FILTER", env: list("KLIPY_CONTENT_FILTER=high"), check: func(c *Config) any { return c.GIF.ContentFilter }, want: "high", level: LevelWarn},
		{key: "IP_LOOKUP_ENABLED", env: list("IP_LOOKUP_ENABLED=true"), check: func(c *Config) any { return c.GeoIP.Enabled }, want: true, level: LevelWarn},
		{key: "EMAIL_ALERT", env: list("EMAIL_ALERT=true"), check: func(c *Config) any { return c.Notify.Email.Enabled }, want: true, level: LevelWarn},
		{key: "EMAIL_HOST", env: list("EMAIL_HOST=smtp.example.com"), check: func(c *Config) any { return c.Notify.Email.SMTP.Host }, want: "smtp.example.com", level: LevelWarn},
		{key: "EMAIL_PORT", env: list("EMAIL_PORT=465"), check: func(c *Config) any { return c.Notify.Email.SMTP.Port }, want: 465, level: LevelWarn},
		{key: "EMAIL_USERNAME", env: list("EMAIL_USERNAME=mailer"), check: func(c *Config) any { return c.Notify.Email.SMTP.User }, want: "mailer", level: LevelWarn},
		{key: "EMAIL_PASSWORD", env: list("EMAIL_PASSWORD=pw-123"), check: func(c *Config) any { return c.Notify.Email.SMTP.Password.Reveal() }, want: "pw-123", level: LevelWarn},
		{key: "EMAIL_FROM", env: list("EMAIL_FROM=a@example.com"), check: func(c *Config) any { return c.Notify.Email.SMTP.From }, want: "a@example.com", level: LevelWarn},
		{key: "EMAIL_SEND_TO", env: list("EMAIL_SEND_TO=a@example.com,b@example.com"), check: func(c *Config) any { return c.Notify.Email.To }, want: []string{"a@example.com", "b@example.com"}, level: LevelWarn},
		{key: "STATS_ENABLED", env: list("STATS_ENABLED=true"), check: func(c *Config) any { return c.Stats.Enabled }, want: true, level: LevelWarn},
		{key: "STATS_SCR", env: list("STATS_SCR=https://s.example.com/s.js"), check: func(c *Config) any { return c.Stats.Src }, want: "https://s.example.com/s.js", level: LevelWarn},
		{key: "STATS_ID", env: list("STATS_ID=abc"), check: func(c *Config) any { return c.Stats.WebsiteID }, want: "abc", level: LevelWarn},
		{key: "BRAND_HTML_INJECTION", env: list("BRAND_HTML_INJECTION=false"), check: func(c *Config) any { return c.Brand.HTML.Injection }, want: false, level: LevelWarn},
		{key: "APP_NAME", env: list("APP_NAME=Example"), check: func(c *Config) any { return c.Brand.App.Name }, want: "Example", level: LevelWarn},
		{key: "APP_TITLE", env: list("APP_TITLE=Example: Meet"), check: func(c *Config) any { return c.Brand.App.Title }, want: "Example: Meet", level: LevelWarn},
		{key: "APP_DESCRIPTION", env: list("APP_DESCRIPTION=desc"), check: func(c *Config) any { return c.Brand.App.Description }, want: "desc", level: LevelWarn},
		{key: "APP_JOIN_DESCRIPTION", env: list("APP_JOIN_DESCRIPTION=join"), check: func(c *Config) any { return c.Brand.App.JoinDescription }, want: "join", level: LevelWarn},
		{key: "UI_LANGUAGE", env: list("UI_LANGUAGE=it"), check: func(c *Config) any { return c.Brand.DefaultLanguage }, want: "it", level: LevelWarn},
		{key: "UI_TRANSLATION_MODE", env: list("UI_TRANSLATION_MODE=auto"), check: func(c *Config) any { return c.Brand.TranslationFallback }, want: "auto", level: LevelWarn},
		{key: "APPLE_TOUCH_ICON_PATH", env: list("APPLE_TOUCH_ICON_PATH=/i.png"), check: func(c *Config) any { return c.Brand.Site["apple_touch_icon_path"] }, want: "/i.png", level: LevelWarn},
		{key: "ABOUT_IMAGE_URL", env: list("ABOUT_IMAGE_URL=https://i.example.com/a.png"), check: func(c *Config) any { return c.Brand.About["image_url"] }, want: "https://i.example.com/a.png", level: LevelWarn},
		{key: "LINKEDIN_URL", env: list("LINKEDIN_URL=https://l.example.com"), check: func(c *Config) any { return c.Brand.About["linkedin_url"] }, want: "https://l.example.com", level: LevelWarn},
		{key: "CONTACT_EMAIL", env: list("CONTACT_EMAIL=c@example.com"), check: func(c *Config) any { return c.Brand.About["contact_email"] }, want: "c@example.com", level: LevelWarn},
		{key: "COPYRIGHT_TEXT", env: list("COPYRIGHT_TEXT=(c) Example"), check: func(c *Config) any { return c.Brand.About["copyright_text"] }, want: "(c) Example", level: LevelWarn},
		{key: "EMAIL_LABEL", env: list("EMAIL_LABEL=Mail us"), check: func(c *Config) any { return c.Brand.About["email_label"] }, want: "Mail us", level: LevelWarn},
		{key: "EMAIL_SUBJECT", env: list("EMAIL_SUBJECT=Hello"), check: func(c *Config) any { return c.Brand.About["email_subject"] }, want: "Hello", level: LevelWarn},
		{key: "ENABLE_PIP", env: list("ENABLE_PIP=false"), check: func(c *Config) any { return c.Buttons.Main["pip"] }, want: false, level: LevelWarn},
		{key: "REMOTE_AUDIO_BUTTON_CLICK_ALLOWED", env: list("REMOTE_AUDIO_BUTTON_CLICK_ALLOWED=true"), check: func(c *Config) any { return c.Buttons.Remote["audio_click_allowed"] }, want: true, level: LevelWarn},
		{key: "REMOTE_VIDEO_BUTTON_CLICK_ALLOWED", env: list("REMOTE_VIDEO_BUTTON_CLICK_ALLOWED=true"), check: func(c *Config) any { return c.Buttons.Remote["video_click_allowed"] }, want: true, level: LevelWarn},

		// Families named only by prefix in Appendix B (one representative each).
		{key: "OIDC_CLIENT_ID", env: list("OIDC_CLIENT_ID=web"), check: func(c *Config) any { return c.Auth.OIDC.ClientID }, want: "web", level: LevelWarn},
		{key: "OIDC_CLIENT_SECRET", env: list("OIDC_CLIENT_SECRET=s-123"), check: func(c *Config) any { return c.Auth.OIDC.ClientSecret.Reveal() }, want: "s-123", level: LevelWarn},
		{key: "OIDC_ENABLED", env: list("OIDC_ENABLED=true"), check: func(c *Config) any { return c.Auth.OIDC.Enabled }, want: true, level: LevelWarn},
		{key: "MATTERMOST_SERVER_URL", env: list("MATTERMOST_SERVER_URL=https://chat.example.com"), check: func(c *Config) any { return c.Integrations.Mattermost.ServerURL }, want: "https://chat.example.com", level: LevelWarn},
		{key: "MATTERMOST_USERNAME", env: list("MATTERMOST_USERNAME=bot"), level: LevelInfo, note: "token"},
		{key: "MATTERMOST_PASSWORD", env: list("MATTERMOST_PASSWORD=pw"), level: LevelInfo, note: "token"},
		{key: "MATTERMOST_TOKEN", env: list("MATTERMOST_TOKEN=t-123"), check: func(c *Config) any { return c.Integrations.Mattermost.Token.Reveal() }, want: "t-123", level: LevelWarn},
		{key: "SENTRY_DSN", env: list("SENTRY_DSN=https://k@o.example.com/1"), check: func(c *Config) any { return c.Observability.Sentry.DSN.Reveal() }, want: "https://k@o.example.com/1", level: LevelWarn},
		{key: "WIDGET_ROOM_ID", env: list("WIDGET_ROOM_ID=support"), check: func(c *Config) any { return c.Brand.Widget["room_id"] }, want: "support", level: LevelWarn},
		{key: "OG_TITLE", env: list("OG_TITLE=Hi"), check: func(c *Config) any { return c.Brand.OG["title"] }, want: "Hi", level: LevelWarn},
		{key: "SITE_NAME", env: list("SITE_NAME=Example"), check: func(c *Config) any { return c.Brand.Site["name"] }, want: "Example", level: LevelWarn},
		{key: "SUPPORT_EMAIL", env: list("SUPPORT_EMAIL=s@example.com"), check: func(c *Config) any { return c.Brand.About["support_email"] }, want: "s@example.com", level: LevelWarn},
		{key: "AUTHOR_NAME", env: list("AUTHOR_NAME=Ada"), check: func(c *Config) any { return c.Brand.About["author_name"] }, want: "Ada", level: LevelWarn},
		{key: "APP_SWITCHER_ENABLED", env: list("APP_SWITCHER_ENABLED=true"), check: func(c *Config) any { return c.Brand.AppSwitcher["enabled"] }, want: "true", level: LevelWarn},
		{key: "WHO_ARE_YOU_HEADING", env: list("WHO_ARE_YOU_HEADING=Who?"), check: func(c *Config) any { return c.Brand.Pages.WhoAreYou["heading"] }, want: "Who?", level: LevelWarn},
	}
	// CHATGPT_*, CHAT_TRANSLATION_* and WHISPER_* follow [03] 2.7 (legacy_ai.go); their cases,
	// one per key with the companion variables each needs, are in legacy_ai_test.go.
	cases = append(cases, aiLegacyCases()...)
	return cases
}

func TestLegacyEnvTable(t *testing.T) {
	cases := legacyCases()
	seen := map[string]bool{}
	for _, tc := range cases {
		seen[tc.key] = true
		t.Run(tc.key, func(t *testing.T) {
			cfg, warns, errs := legacyOnly(t, nil, tc.env...)
			if len(errs) != 0 {
				t.Fatalf("errors: %v", errs)
			}
			if tc.check != nil {
				if got := tc.check(cfg); !reflect.DeepEqual(got, tc.want) {
					t.Fatalf("got %#v, want %#v", got, tc.want)
				}
			}
			var report *Warning
			for i := range warns {
				if warns[i].Key == tc.key {
					report = &warns[i]
				}
			}
			if report == nil {
				t.Fatalf("no report for %s: %v", tc.key, warns)
			}
			if report.Level != tc.level {
				t.Errorf("report level = %d, want %d (%s)", report.Level, tc.level, report.Msg)
			}
			if tc.level == LevelWarn && tc.note == "" && !strings.Contains(report.Msg, "mapped to") {
				t.Errorf("applied key must say where it went: %s", report.Msg)
			}
			if tc.note != "" && !strings.Contains(report.Msg, tc.note) {
				t.Errorf("report %q misses %q", report.Msg, tc.note)
			}
			// No value, secret or not, may appear in any report.
			for _, w := range warns {
				for _, e := range tc.env {
					if _, v, _ := strings.Cut(e, "="); len(v) >= 6 && strings.Contains(w.String(), v) {
						t.Errorf("report %q leaks the value of %s", w, e)
					}
				}
			}
		})
	}
	// Every rule has a case.
	for _, r := range legacyRules {
		if !seen[r.key] {
			t.Errorf("legacyRules has %s but TestLegacyEnvTable does not", r.key)
		}
	}
	for _, a := range legacyAIKeys {
		if !seen[a.key] {
			t.Errorf("legacyAIKeys has %s but TestLegacyEnvTable does not", a.key)
		}
	}
	for _, r := range legacyButtonRows {
		if !seen[r.env] {
			t.Errorf("legacyButtonRows has %s but TestLegacyEnvTable does not", r.env)
		}
	}
	if len(cases) < 90 {
		t.Errorf("only %d cases", len(cases))
	}
}

func TestLegacyYAMLWinsOverLegacyEnv(t *testing.T) {
	cases := []struct {
		name     string
		explicit string
		env      string
		get      func(*Config) any
		want     any
	}{
		{"scalar", "room.max_participants", "ROOM_MAX_PARTICIPANTS=9", func(c *Config) any { return c.Room.MaxParticipants }, 8},
		{"listen via PORT", "server.listen", "PORT=1234", func(c *Config) any { return c.Server.Listen }, ":3000"},
		{"secret", "auth.secret", "JWT_KEY=" + strings.Repeat("x7", 20), func(c *Config) any { return c.Auth.Secret.Reveal() }, ""},
		{"map entry", "brand.og.title", "OG_TITLE=env", func(c *Config) any { return c.Brand.OG["title"] }, ""},
		{"api keys", "api.keys", "API_KEY_SECRET=" + strings.Repeat("x7", 20), func(c *Config) any { return c.API.KeySecret.Reveal() }, ""},
		{"oidc family", "auth.oidc.client_id", "OIDC_CLIENT_ID=env", func(c *Config) any { return c.Auth.OIDC.ClientID }, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg, warns, errs := legacyOnly(t, []string{tc.explicit}, tc.env)
			if len(errs) != 0 {
				t.Fatal(errs)
			}
			if got := tc.get(cfg); got != tc.want {
				t.Fatalf("legacy env overrode the YAML: %#v", got)
			}
			key, _, _ := strings.Cut(tc.env, "=")
			if !hasWarning(warns, LevelInfo, key, "is set in the configuration file") {
				t.Errorf("no INFO about the ignored variable: %v", warns)
			}
		})
	}
}

func TestLegacyAppliesThroughLoadOnlyWhenYAMLLacksKey(t *testing.T) {
	p := writeFile(t, "c.yaml", "room:\n  max_participants: 3\n")
	cfg, _ := mustLoad(t, p, secretEnv(t), "ROOM_MAX_PARTICIPANTS=7", "LOBBY_ENABLED=true")
	if cfg.Room.MaxParticipants != 3 || !cfg.Room.LobbyDefault {
		t.Fatalf("max=%d lobby=%v", cfg.Room.MaxParticipants, cfg.Room.LobbyDefault)
	}
}

func TestLegacyCompatSwitch(t *testing.T) {
	cfg, warns := mustLoad(t, "", secretEnv(t), "ROOM_MAX_PARTICIPANTS=3", "AEDES_COMPAT_MIROTALK_ENV=false")
	if cfg.Room.MaxParticipants != 8 {
		t.Fatalf("legacy env applied despite AEDES_COMPAT_MIROTALK_ENV=false: %d", cfg.Room.MaxParticipants)
	}
	for _, w := range warns {
		if strings.Contains(w.Msg, "legacy MiroTalk") {
			t.Errorf("legacy report with compat off: %s", w)
		}
	}
	cfg, _ = mustLoad(t, "", secretEnv(t), "ROOM_MAX_PARTICIPANTS=3", "AEDES_COMPAT_MIROTALK_ENV=true")
	if cfg.Room.MaxParticipants != 3 {
		t.Fatal("explicit true must keep the mapping on")
	}
	if _, _, err := Load("", []string{secretEnv(t), "AEDES_COMPAT_MIROTALK_ENV=perhaps"}); err == nil {
		t.Fatal("an invalid AEDES_COMPAT_MIROTALK_ENV must be an error")
	}
}

func TestLegacyEnvBeatenByAedesEnv(t *testing.T) {
	cfg, _ := mustLoad(t, "", secretEnv(t), "ROOM_MAX_PARTICIPANTS=3", "AEDES_ROOM_MAX_PARTICIPANTS=4")
	if cfg.Room.MaxParticipants != 4 {
		t.Fatalf("AEDES_* must win over legacy env: %d", cfg.Room.MaxParticipants)
	}
}

func TestLegacyPlaceholdersAreRefused(t *testing.T) {
	cases := []struct {
		name string
		env  []string
		want string
	}{
		{"JWT_KEY MiroTalk default", list("JWT_KEY=mirotalkp2p_default_secret"), "auth.secret: is a placeholder"},
		{"JWT_KEY changeme padded", list("JWT_KEY=changeme-changeme-changeme-changeme"), "auth.secret: is a placeholder"},
		{"JWT_KEY too short", list("JWT_KEY=abc123XYZ"), "auth.secret: is 9 bytes"},
		{"API_KEY_SECRET MiroTalk default", list("JWT_KEY="+randHex(t, 32), "API_KEY_SECRET=mirotalkp2p_default_secret"), "api.keys[0].key: is a placeholder"},
		{"default host credentials", list("JWT_KEY="+randHex(t, 32), "HOST_PROTECTED=true", "HOST_USERS=username:password"), "default host credentials"},
		{"default host credentials JSON", list("JWT_KEY="+randHex(t, 32), "HOST_PROTECTED=true", `HOST_USERS=[{"username":"username","password":"password","displayName":"username","allowedRooms":["*"]}]`), "default host credentials"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := Load("", tc.env)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
			for _, e := range tc.env {
				if _, v, _ := strings.Cut(e, "="); len(v) > 8 && strings.Contains(err.Error(), v) {
					t.Errorf("error echoes %s", e)
				}
			}
		})
	}
}

func TestLegacyOpenAIPlaceholderKeyIsNeverApplied(t *testing.T) {
	// The template value of MiroTalk's .env is treated as "no key" ([03] 2.7), with a WARN.
	cfg, warns, errs := legacyOnly(t, nil, "CHATGPT_ENABLED=true", "CHATGPT_APIKEY=YourOpenAiApiKey")
	if len(errs) != 0 || prov(cfg, "legacy-chatgpt").APIKey.IsSet() {
		t.Fatalf("errs=%v provider=%+v", errs, prov(cfg, "legacy-chatgpt"))
	}
	if !hasWarning(warns, LevelWarn, "CHATGPT_APIKEY", "placeholder") {
		t.Fatalf("%v", warns)
	}
}

func TestLegacyHostUsersForms(t *testing.T) {
	jwtKey := "JWT_KEY=" + randHex(t, 32)
	t.Run("compact", func(t *testing.T) {
		cfg, _ := mustLoad(t, "", jwtKey, "HOST_USERS=alice:0e3f9a1c77d4:Alice:standup|retro,bob:6d1a90b2c5e8")
		if len(cfg.Auth.HostUsers) != 2 || cfg.Auth.HostUsers[0].DisplayName != "Alice" || !reflect.DeepEqual(cfg.Auth.HostUsers[0].AllowedRooms, []string{"standup", "retro"}) {
			t.Fatalf("%+v", cfg.Auth.HostUsers)
		}
	})
	t.Run("json", func(t *testing.T) {
		cfg, _ := mustLoad(t, "", jwtKey, `HOST_USERS=[{"username":"alice","password":"0e3f9a1c77d4","displayName":"Alice","allowedRooms":["a*"]}]`)
		if len(cfg.Auth.HostUsers) != 1 || cfg.Auth.HostUsers[0].AllowedRooms[0] != "a*" {
			t.Fatalf("%+v", cfg.Auth.HostUsers)
		}
	})
	t.Run("invalid", func(t *testing.T) {
		_, _, err := Load("", []string{jwtKey, "HOST_USERS=alice"})
		if err == nil || !strings.Contains(err.Error(), "HOST_USERS") {
			t.Fatalf("%v", err)
		}
	})
}

func TestLegacyPresentersCSV(t *testing.T) {
	cfg, _ := mustLoad(t, "", secretEnv(t), "PRESENTERS=a@example.com, b@example.com ,,*")
	if !reflect.DeepEqual(cfg.Auth.Presenters, []string{"a@example.com", "b@example.com", "*"}) {
		t.Fatalf("%v", cfg.Auth.Presenters)
	}
}

func TestLegacyHostPortCombinations(t *testing.T) {
	cases := []struct {
		env  []string
		want string
	}{
		{list("PORT=3010"), ":3010"},
		{list("HOST=127.0.0.1"), "127.0.0.1:3000"},
		{list("HOST=127.0.0.1", "PORT=3010"), "127.0.0.1:3010"},
		{list("PORT=3010", "HOST=::1"), "[::1]:3010"},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.env, ","), func(t *testing.T) {
			cfg, _, errs := legacyOnly(t, nil, tc.env...)
			if len(errs) != 0 || cfg.Server.Listen != tc.want {
				t.Fatalf("listen=%q errs=%v", cfg.Server.Listen, errs)
			}
		})
	}
	if _, _, errs := legacyOnly(t, nil, "PORT=abc"); len(errs) != 1 {
		t.Fatalf("PORT=abc must be an error: %v", errs)
	}
}

func TestLegacyTrustProxy(t *testing.T) {
	cfg, warns, errs := legacyOnly(t, nil, "TRUST_PROXY=true")
	if len(errs) != 0 || !reflect.DeepEqual(cfg.Server.TrustedProxies, rfc1918) {
		t.Fatalf("true: %v %v", cfg.Server.TrustedProxies, errs)
	}
	if !hasWarning(warns, LevelWarn, "TRUST_PROXY", "explicit CIDRs") {
		t.Errorf("TRUST_PROXY=true must warn about the broad trust: %v", warns)
	}
	cfg, _, errs = legacyOnly(t, nil, "TRUST_PROXY=false")
	if len(errs) != 0 || len(cfg.Server.TrustedProxies) != 0 {
		t.Fatalf("false: %v %v", cfg.Server.TrustedProxies, errs)
	}
	cfg, _, errs = legacyOnly(t, nil, "TRUST_PROXY=10.1.0.0/16, 192.0.2.7")
	if len(errs) != 0 || !reflect.DeepEqual(cfg.Server.TrustedProxies, []string{"10.1.0.0/16", "192.0.2.7"}) {
		t.Fatalf("list: %v %v", cfg.Server.TrustedProxies, errs)
	}
	if _, _, errs = legacyOnly(t, nil, "TRUST_PROXY=loopback"); len(errs) != 1 {
		t.Fatalf("unsupported keyword must be an error: %v", errs)
	}
}

func TestLegacyIPWhitelistNeedsEnabled(t *testing.T) {
	cfg, warns, _ := legacyOnly(t, nil, "IP_WHITELIST_ALLOWED=192.0.2.1")
	if len(cfg.HTTP.IPAllow) != 0 || !hasWarning(warns, LevelInfo, "IP_WHITELIST_ALLOWED", "IP_WHITELIST_ENABLED") {
		t.Fatalf("allow-list applied while disabled: %v %v", cfg.HTTP.IPAllow, warns)
	}
}

func TestLegacySTUNAndTURNGating(t *testing.T) {
	cfg, warns, _ := legacyOnly(t, nil, "STUN_SERVER_ENABLED=false", "STUN_SERVER_URL=stun:s.example.com")
	if len(cfg.TURN.StunURLs) != 0 || !hasWarning(warns, LevelInfo, "STUN_SERVER_URL", "STUN_SERVER_ENABLED is false") {
		t.Fatalf("%v %v", cfg.TURN.StunURLs, warns)
	}
	cfg, warns, _ = legacyOnly(t, nil, "TURN_SERVER_URL=turn:t.example.com")
	if len(cfg.TURN.TURNURLs) != 0 || !hasWarning(warns, LevelInfo, "TURN_SERVER_URL", "TURN_SERVER_ENABLED is not true") {
		t.Fatalf("%v %v", cfg.TURN.TURNURLs, warns)
	}
}

func TestLegacyStaticTURNCredentialsAreRefused(t *testing.T) {
	const pw = "SENTINEL-turn-password"
	env := []string{secretEnv(t), "TURN_SERVER_ENABLED=true", "TURN_SERVER_URL=turn:t.example.com:3478",
		"TURN_SERVER_USERNAME=user", "TURN_SERVER_CREDENTIAL=" + pw, "AEDES_TURN_SECRET=" + randHex(t, 32)}
	_, _, err := Load("", env)
	if err == nil {
		t.Fatal("static TURN credentials must be refused even when turn.secret is set")
	}
	for _, want := range []string{"TURN_SERVER_USERNAME", "TURN_SERVER_CREDENTIAL", "turn.secret"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error misses %q: %v", want, err)
		}
	}
	if strings.Contains(err.Error(), pw) {
		t.Fatal("error echoes the TURN credential")
	}
	// Disabled TURN: the leftovers are ignored, not fatal.
	cfg, warns := mustLoad(t, "", secretEnv(t), "TURN_SERVER_ENABLED=false", "TURN_SERVER_USERNAME=user", "TURN_SERVER_CREDENTIAL="+pw)
	if len(cfg.TURN.TURNURLs) != 0 || !hasWarning(warns, LevelInfo, "TURN_SERVER_CREDENTIAL", "not applied") {
		t.Fatalf("%v %v", cfg.TURN.TURNURLs, warns)
	}
}

func TestLegacyTURNURLWithoutCredentialsNeedsSecret(t *testing.T) {
	_, _, err := Load("", []string{secretEnv(t), "TURN_SERVER_ENABLED=true", "TURN_SERVER_URL=turn:t.example.com:3478"})
	if err == nil || !strings.Contains(err.Error(), "turn.secret") {
		t.Fatalf("a TURN URL without turn.secret must be refused: %v", err)
	}
}

func TestLegacyFileIndirection(t *testing.T) {
	secret := randHex(t, 32)
	p := writeFile(t, "jwt", secret+"\n")
	cfg, warns := mustLoad(t, "", "JWT_KEY_FILE="+p)
	if !cfg.Auth.Secret.Equal(secret) {
		t.Fatal("JWT_KEY_FILE not honoured")
	}
	if !hasWarning(warns, LevelWarn, "JWT_KEY", "mapped to auth.secret") {
		t.Errorf("%v", warns)
	}
	if _, _, err := Load("", []string{"JWT_KEY=" + secret, "JWT_KEY_FILE=" + p}); err == nil {
		t.Fatal("JWT_KEY and JWT_KEY_FILE together must be an error")
	}
	// Family secret (OIDC_CLIENT_SECRET_FILE).
	cs := writeFile(t, "oidc", "oidc-secret-value\n")
	c2, _, errs := legacyOnly(t, nil, "OIDC_CLIENT_SECRET_FILE="+cs)
	if len(errs) != 0 || c2.Auth.OIDC.ClientSecret.Reveal() != "oidc-secret-value" {
		t.Fatalf("family *_FILE: %v %v", c2.Auth.OIDC.ClientSecret, errs)
	}
	// A *_FILE variable of a non-secret key is not an indirection.
	_, warns, _ = legacyOnly(t, nil, "OIDC_CLIENT_ID_FILE="+cs)
	if !hasWarning(warns, LevelWarn, "OIDC_CLIENT_ID_FILE", "no Aedes equivalent") {
		t.Errorf("%v", warns)
	}
}

func TestLegacyUnmappedFamilyKeysWarn(t *testing.T) {
	keys := []string{
		"OIDC_SOMETHING_ELSE", "SHOW_SOME_BUTTON", "SENTRY_NOPE", "MATTERMOST_FOO", "APP_NOPE",
		"HOME_PAGE_TITLE", "SOME_LABEL", "ABOUT_DESCRIPTION", "WHO_HEADING",
	}
	env := make([]string, 0, len(keys))
	for _, k := range keys {
		env = append(env, k+"=SENTINEL-value")
	}
	_, warns, errs := legacyOnly(t, nil, env...)
	if len(errs) != 0 {
		t.Fatal(errs)
	}
	for _, key := range keys {
		if !hasWarning(warns, LevelWarn, key, "no Aedes equivalent") {
			t.Errorf("no \"no Aedes equivalent\" WARN for %s: %v", key, warns)
		}
	}
	for _, w := range warns {
		if strings.Contains(w.String(), "SENTINEL") {
			t.Errorf("a report leaks the value: %s", w)
		}
	}
}

// A family variable that is not a known key is never silently dropped, and one that is an
// explicit rule is not reported twice.
func TestLegacyFamiliesDoNotShadowExplicitKeys(t *testing.T) {
	_, warns, _ := legacyOnly(t, nil, "EMAIL_LABEL=x", "APP_SWITCHER_X=1", "SHOW_ACTIVE_ROOMS=true", "OIDC_AUTH_REQUIRED=true", "UI_LANGUAGE=it")
	for _, w := range warns {
		if strings.Contains(w.Msg, "no Aedes equivalent") {
			t.Errorf("explicit or family-mapped key reported as unmapped: %s", w)
		}
	}
}

func TestLegacyAPPFamilyDerivesBrandApp(t *testing.T) {
	cfg, warns, errs := legacyOnly(t, nil, "APP_JOIN_DESCRIPTION=hello", "APP_SWITCHER_URL=https://a.example.com")
	if len(errs) != 0 || cfg.Brand.App.JoinDescription != "hello" || cfg.Brand.AppSwitcher["url"] != "https://a.example.com" {
		t.Fatalf("%+v %v", cfg.Brand, errs)
	}
	if !hasWarning(warns, LevelWarn, "APP_JOIN_DESCRIPTION", "mapped to brand.app.join_description") {
		t.Errorf("%v", warns)
	}
}

func TestLegacyButtonRegistryIsAppendOnly(t *testing.T) {
	// Every row must name a real buttons group and a non-empty flag, so P1-T18 can only append valid rows.
	groups := map[string]bool{}
	for _, l := range allLeaves() {
		if l.Map && strings.HasPrefix(l.Path, "buttons.") {
			groups[strings.TrimPrefix(l.Path, "buttons.")] = true
		}
	}
	seen := map[string]bool{}
	for _, r := range legacyButtonRows {
		if !groups[r.group] || r.flag == "" || r.env == "" {
			t.Errorf("invalid registry row %+v", r)
		}
		if seen[r.env] {
			t.Errorf("duplicate registry row for %s", r.env)
		}
		seen[r.env] = true
	}
}

func TestLegacyShowRegistryExtensionPoint(t *testing.T) {
	// P1-T18 extends the registry by appending rows; nothing else has to change.
	saved := legacyButtonRows
	legacyButtonRows = append(legacyButtonRows[:len(legacyButtonRows):len(legacyButtonRows)], legacyButtonRow{"SHOW_TEST_FLAG", "chat", "test_flag"})
	t.Cleanup(func() { legacyButtonRows = saved })
	cfg, warns, errs := legacyOnly(t, nil, "SHOW_TEST_FLAG=false")
	if len(errs) != 0 || cfg.Buttons.Chat["test_flag"] != false || len(cfg.Buttons.Chat) != 1 {
		t.Fatalf("%v %v", cfg.Buttons.Chat, errs)
	}
	if !hasWarning(warns, LevelWarn, "SHOW_TEST_FLAG", "mapped to buttons.chat.test_flag") {
		t.Errorf("%v", warns)
	}
}

func TestLegacyInvalidValuesAreErrorsNamingTheKey(t *testing.T) {
	for _, env := range []string{"ROOM_MAX_PARTICIPANTS=many", "LOBBY_ENABLED=maybe", "JWT_EXP=soon", "HOST_MIN_LOGIN_BLOCK_TIME=1h", "LOGS_DEBUG=2"} {
		key, _, _ := strings.Cut(env, "=")
		_, _, errs := legacyOnly(t, nil, env)
		if len(errs) != 1 || !strings.Contains(errs[0].Error(), key) {
			t.Errorf("%s: %v", env, errs)
		}
	}
}

func TestLegacyEmptyValueIsUnset(t *testing.T) {
	cfg, warns, _ := legacyOnly(t, nil, "ROOM_MAX_PARTICIPANTS=", "TZ=")
	if cfg.Room.MaxParticipants != 8 || len(warns) != 0 {
		t.Fatalf("%d %v", cfg.Room.MaxParticipants, warns)
	}
}

func TestLegacyTZAndNodeEnvAreInfoOnly(t *testing.T) {
	_, warns := mustLoad(t, "", secretEnv(t), "TZ=Europe/Rome", "NODE_ENV=production")
	for _, key := range []string{"TZ", "NODE_ENV"} {
		if !hasWarning(warns, LevelInfo, key, "ignored") {
			t.Errorf("%s not reported at INFO: %v", key, warns)
		}
	}
	for _, w := range warns {
		if w.Level == LevelWarn {
			t.Errorf("unexpected WARN: %s", w)
		}
	}
}

// parseDotenv reads KEY=value lines (comments and blanks skipped) from a MiroTalk-style .env file.
func parseDotenv(t *testing.T, path string) []string {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	var out []string
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if line := strings.TrimSpace(sc.Text()); line != "" && !strings.HasPrefix(line, "#") {
			out = append(out, line)
		}
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestLegacyMirotalkEnvFile(t *testing.T) {
	env := parseDotenv(t, filepath.Join("testdata", "mirotalk.env"))
	cfg, warns := mustLoad(t, "", env...)
	if cfg.Server.Listen != "0.0.0.0:3010" || cfg.Room.MaxParticipants != 5 || !cfg.Room.LobbyDefault ||
		cfg.Auth.JWT.TTL.Std() != 2*time.Hour || cfg.Log.Format != "json" || cfg.Log.Level != "info" ||
		!cfg.Access.HostProtected || cfg.RateLimit.HTTP.Login.Max != 4 || cfg.RateLimit.HTTP.Login.Window.Std() != 20*time.Minute ||
		!reflect.DeepEqual(cfg.Auth.Presenters, []string{"alice@example.com", "bob@example.com"}) ||
		len(cfg.HTTP.CORS.Origins) != 2 || cfg.Brand.App.Name != "Example Meet" || cfg.Brand.OG["title"] != "Example Meet" ||
		cfg.Brand.Widget["room_id"] != "support" || !cfg.API.ShowActiveRooms ||
		len(cfg.API.Keys) != 1 || cfg.API.Keys[0].Name != "default" || !reflect.DeepEqual(cfg.TURN.StunURLs, []string{"stun:stun.example.com:3478"}) {
		t.Fatalf("mirotalk.env misapplied: %+v", cfg.Server)
	}
	if len(cfg.Server.TrustedProxies) != len(rfc1918) {
		t.Errorf("TRUST_PROXY=true: %v", cfg.Server.TrustedProxies)
	}
	if !hasWarning(warns, LevelWarn, "JWT_KEY", "auth.secret") || !hasWarning(warns, LevelInfo, "TZ", "ignored") {
		t.Errorf("reports missing: %v", warns)
	}
}
