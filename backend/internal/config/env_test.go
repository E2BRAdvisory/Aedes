package config

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestEnvNamesAreUniqueAndPrefixed(t *testing.T) {
	seen := map[string]string{}
	for _, l := range allLeaves() {
		if !strings.HasPrefix(l.Env, "AEDES_") {
			t.Errorf("%s: env name %q lacks the AEDES_ prefix", l.Path, l.Env)
		}
		if other, dup := seen[l.Env]; dup {
			t.Errorf("%s and %s share the environment name %s", l.Path, other, l.Env)
		}
		seen[l.Env] = l.Path
		if l.Secret {
			if other, dup := seen[l.Env+"_FILE"]; dup {
				t.Errorf("%s_FILE collides with %s", l.Env, other)
			}
		}
	}
	// A map prefix must not swallow the name of a plain leaf.
	for _, m := range allLeaves() {
		if !m.Map {
			continue
		}
		for _, l := range allLeaves() {
			if !l.Map && strings.HasPrefix(l.Env, m.Env) {
				t.Errorf("leaf %s is hidden by the open section prefix %s", l.Env, m.Env)
			}
		}
	}
}

func TestEnvSpecNames(t *testing.T) {
	// Names documented in [01] 6.3 and the e2e harness.
	for _, name := range []string{
		"AEDES_SERVER_LISTEN", "AEDES_SERVER_PUBLIC_URL", "AEDES_SERVER_SHUTDOWN_TIMEOUT", "AEDES_LOG_LEVEL",
		"AEDES_AUTH_SECRET", "AEDES_TURN_SECRET", "AEDES_TURN_CREDENTIAL_TTL", "AEDES_ROOM_HOST_REELECTION",
		"AEDES_ROOM_MAX_PARTICIPANTS", "AEDES_API_SHOW_ACTIVE_ROOMS", "AEDES_GIF_KLIPY_KEY", "AEDES_AUTH_JWT_TTL",
		"AEDES_AUTH_TOKEN_MAX_TTL", "AEDES_HTTP_EMBED_ORIGINS", "AEDES_SIGNALING_ALLOWED_ORIGINS",
	} {
		found := false
		for _, l := range allLeaves() {
			found = found || l.Env == name
		}
		if !found {
			t.Errorf("%s is not an addressable key", name)
		}
	}
}

func TestEnvOverrides(t *testing.T) {
	cases := []struct {
		env  string
		val  string
		get  func(*Config) any
		want any
	}{
		{"AEDES_SERVER_LISTEN", "127.0.0.1:9", func(c *Config) any { return c.Server.Listen }, "127.0.0.1:9"},
		{"AEDES_SERVER_PUBLIC_URL", "https://x.example.com", func(c *Config) any { return c.Server.PublicURL }, "https://x.example.com"},
		{"AEDES_SERVER_SHUTDOWN_TIMEOUT", "45s", func(c *Config) any { return c.Server.ShutdownTimeout.Std() }, 45 * time.Second},
		{"AEDES_SERVER_SHUTDOWN_TIMEOUT", "30", func(c *Config) any { return c.Server.ShutdownTimeout.Std() }, 30 * time.Second},
		{"AEDES_TURN_CREDENTIAL_TTL", "12h", func(c *Config) any { return c.TURN.CredentialTTL.Std() }, 12 * time.Hour},
		{"AEDES_AUTH_TOKEN_MAX_TTL", "2d", func(c *Config) any { return c.Auth.Token.MaxTTL.Std() }, 48 * time.Hour},
		{"AEDES_ROOM_MAX_PARTICIPANTS", "6", func(c *Config) any { return c.Room.MaxParticipants }, 6},
		{"AEDES_ROOM_LOBBY_DEFAULT", "yes", func(c *Config) any { return c.Room.LobbyDefault }, true},
		{"AEDES_ROOM_HOST_REELECTION", "0", func(c *Config) any { return c.Room.HostReelection }, false},
		{"AEDES_ROOM_UNIQUE_NAMES", "FALSE", func(c *Config) any { return c.Room.UniqueNames }, false},
		{"AEDES_ROOM_WHITEBOARD_MAX_BYTES", "4194304", func(c *Config) any { return c.Room.Whiteboard.MaxBytes }, 4194304},
		{"AEDES_HTTP_CORS_ORIGINS", "https://a.example.com, https://b.example.com", func(c *Config) any { return strings.Join(c.HTTP.CORS.Origins, "|") }, "https://a.example.com|https://b.example.com"},
		{"AEDES_HTTP_EMBED_ORIGINS", `["https://a.example.com"]`, func(c *Config) any { return strings.Join(c.HTTP.Embed.Origins, "|") }, "https://a.example.com"},
		{"AEDES_TURN_STUN_URLS", "stun:a.example.com,stun:b.example.com", func(c *Config) any { return len(c.TURN.StunURLs) }, 2},
		{"AEDES_AUTH_PRESENTERS", "a@example.com", func(c *Config) any { return c.Auth.Presenters[0] }, "a@example.com"},
		{"AEDES_AUTH_HOST_USERS", "alice:0e3f9a1c77d4:Alice:r1|r2", func(c *Config) any { return c.Auth.HostUsers[0].AllowedRooms[1] }, "r2"},
		{"AEDES_API_KEYS", "ci:" + strings.Repeat("a1b2c3d4", 4) + ",ops:" + strings.Repeat("e5f6a7b8", 4), func(c *Config) any { return len(c.API.Keys) }, 2},
		{"AEDES_GIF_KLIPY_KEY", "k-1234", func(c *Config) any { return c.GIF.KlipyKey.Reveal() }, "k-1234"},
		{"AEDES_OBSERVABILITY_SENTRY_TRACES_SAMPLE_RATE", "0.25", func(c *Config) any { return c.Observability.Sentry.TracesSampleRate }, 0.25},
		{"AEDES_BRAND_OG_TITLE", "Hello", func(c *Config) any { return c.Brand.OG["title"] }, "Hello"},
		{"AEDES_BRAND_PAGES_WHO_ARE_YOU_HEADING", "Who?", func(c *Config) any { return c.Brand.Pages.WhoAreYou["heading"] }, "Who?"},
		{"AEDES_BUTTONS_MAIN_PIP", "false", func(c *Config) any { return c.Buttons.Main["pip"] }, false},
		{"AEDES_BUTTONS_AI_CHAT", "true", func(c *Config) any { return c.Buttons.AI["chat"] }, true},
		{"AEDES_AI_ENABLED", "true", func(c *Config) any { return c.AI.Enabled }, true},
	}
	for _, tc := range cases {
		t.Run(tc.env+"="+tc.val, func(t *testing.T) {
			s := newTestState(map[string]string{tc.env: tc.val})
			s.applyEnv()
			if len(s.errs) != 0 {
				t.Fatalf("errors: %v", s.errs)
			}
			if got := tc.get(s.cfg); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("got %#v, want %#v", got, tc.want)
			}
		})
	}
}

func TestEnvInvalidValuesNameTheVariableNotTheValue(t *testing.T) {
	cases := []struct{ env, val string }{
		{"AEDES_ROOM_MAX_PARTICIPANTS", "lots-SENTINEL"},
		{"AEDES_ROOM_LOBBY_DEFAULT", "perhaps-SENTINEL"},
		{"AEDES_ROOM_IDLE_TTL", "soon-SENTINEL"},
		{"AEDES_OBSERVABILITY_SENTRY_TRACES_SAMPLE_RATE", "x-SENTINEL"},
		{"AEDES_HTTP_CORS_ORIGINS", "[not-json-SENTINEL"},
		{"AEDES_AUTH_HOST_USERS", "[not-json-SENTINEL"},
		{"AEDES_API_KEYS", "no-colon-SENTINEL"},
		{"AEDES_BUTTONS_MAIN_PIP", "maybe-SENTINEL"},
	}
	for _, tc := range cases {
		t.Run(tc.env, func(t *testing.T) {
			s := newTestState(map[string]string{tc.env: tc.val})
			s.applyEnv()
			if len(s.errs) != 1 {
				t.Fatalf("want exactly one error, got %v", s.errs)
			}
			msg := s.errs[0].Error()
			if !strings.Contains(msg, tc.env) {
				t.Errorf("error does not name %s: %s", tc.env, msg)
			}
			if strings.Contains(msg, "SENTINEL") {
				t.Errorf("error echoes the value: %s", msg)
			}
		})
	}
}

func TestEnvEmptyValueCountsAsUnset(t *testing.T) {
	cfg, _ := mustLoad(t, writeFile(t, "c.yaml", "server:\n  public_url: https://y.example.com\n"),
		secretEnv(t), "AEDES_SERVER_PUBLIC_URL=")
	if cfg.Server.PublicURL != "https://y.example.com" {
		t.Fatalf("an empty variable must not clear the YAML value: %q", cfg.Server.PublicURL)
	}
}

func TestEnvOverridesYAML(t *testing.T) {
	p := writeFile(t, "c.yaml", "server:\n  public_url: https://yaml.example.com\nbrand:\n  og:\n    title: from yaml\n    keep: me\n")
	cfg, _ := mustLoad(t, p, secretEnv(t), "AEDES_SERVER_PUBLIC_URL=https://env.example.com", "AEDES_BRAND_OG_TITLE=from env")
	if cfg.Server.PublicURL != "https://env.example.com" {
		t.Fatalf("env must beat YAML: %q", cfg.Server.PublicURL)
	}
	if cfg.Brand.OG["title"] != "from env" || cfg.Brand.OG["keep"] != "me" {
		t.Fatalf("open section must merge entry by entry: %v", cfg.Brand.OG)
	}
}

func TestEnvSecretFileIndirection(t *testing.T) {
	secret := randHex(t, 32)
	p := writeFile(t, "auth_secret", secret+"\n")
	cfg, warns := mustLoad(t, "", "AEDES_AUTH_SECRET_FILE="+p)
	if !cfg.Auth.Secret.Equal(secret) {
		t.Fatal("secret from file not applied (or the trailing newline was kept)")
	}
	if !hasWarning(warns, LevelInfo, "auth.secret", "set from environment") {
		t.Errorf("missing INFO about a secret set from env: %v", warns)
	}
	for _, w := range warns {
		if strings.Contains(w.String(), secret) {
			t.Fatal("warning leaks the secret")
		}
	}
}

func TestEnvSecretFileErrors(t *testing.T) {
	p := writeFile(t, "s", randHex(t, 32))
	cases := map[string][]string{
		"both set":     {"AEDES_AUTH_SECRET=" + randHex(t, 32), "AEDES_AUTH_SECRET_FILE=" + p},
		"missing file": {"AEDES_AUTH_SECRET_FILE=" + filepath.Join(t.TempDir(), "nope")},
	}
	for name, env := range cases {
		t.Run(name, func(t *testing.T) {
			_, _, err := Load("", env)
			if err == nil || !strings.Contains(err.Error(), "AEDES_AUTH_SECRET") {
				t.Fatalf("want an error naming AEDES_AUTH_SECRET, got %v", err)
			}
		})
	}
	big := writeFile(t, "big", strings.Repeat("a", maxSecretFileBytes+1))
	if _, _, err := Load("", []string{"AEDES_AUTH_SECRET_FILE=" + big}); err == nil || !strings.Contains(err.Error(), "larger than") {
		t.Fatalf("oversized secret file accepted: %v", err)
	}
}

// Every secret key honours the *_FILE indirection, not just auth.secret.
func TestEnvEverySecretKeyAcceptsFile(t *testing.T) {
	n := 0
	for _, l := range allLeaves() {
		if !l.Secret {
			continue
		}
		n++
		t.Run(l.Path, func(t *testing.T) {
			dir := t.TempDir()
			f := filepath.Join(dir, "v")
			if err := os.WriteFile(f, []byte("from-file-"+l.Path+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			s := &state{cfg: Default(), env: map[string]string{l.Env + "_FILE": f}, explicit: map[string]bool{}}
			s.applyEnv()
			if len(s.errs) != 0 || len(s.warns) == 0 {
				t.Fatalf("errs=%v warns=%v", s.errs, s.warns)
			}
			if got := fieldOf(s.cfg, l).String(); got != "from-file-"+l.Path {
				t.Fatalf("value not read from file: %q", got)
			}
			for _, w := range s.warns {
				if w.Level == LevelWarn {
					t.Errorf("unexpected warning: %s", w)
				}
			}
		})
	}
	if n < 10 {
		t.Fatalf("only %d secret keys found; the schema walk is broken", n)
	}
}

func TestEnvUnknownAedesVariableWarns(t *testing.T) {
	_, warns := mustLoad(t, "", secretEnv(t), "AEDES_SERVER_LISTN=:1", "AEDES_CONFIG=", "AEDES_DEV=1",
		"AEDES_E2E_PORT=3100", "AEDES_AI_PROVIDERS_X_API_KEY=x", "AEDES_COMPAT_MIROTALK_ENV=true", "AEDES_SPEC_DIR=/x")
	if !hasWarning(warns, LevelWarn, "AEDES_SERVER_LISTN", "unknown environment variable") {
		t.Errorf("typo not reported: %v", warns)
	}
	for _, w := range warns {
		if w.Level == LevelWarn && w.Key != "AEDES_SERVER_LISTN" {
			t.Errorf("unexpected warning %s", w)
		}
	}
}

func TestEnvVariablesReferencedByInterpolationAreNotUnknown(t *testing.T) {
	p := writeFile(t, "c.yaml", "survey:\n  url: https://s.example.com/${AEDES_MY_SURVEY_PATH}\n")
	cfg, warns := mustLoad(t, p, secretEnv(t), "AEDES_MY_SURVEY_PATH=abc")
	if cfg.Survey.URL != "https://s.example.com/abc" {
		t.Fatalf("%q", cfg.Survey.URL)
	}
	for _, w := range warns {
		if w.Level == LevelWarn {
			t.Errorf("unexpected warning: %s", w)
		}
	}
}
