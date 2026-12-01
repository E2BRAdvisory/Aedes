package config

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"
)

func TestLoadDefaults(t *testing.T) {
	// The package directory holds no config.yaml, so "no path" means defaults + environment.
	cfg, warns := mustLoad(t, "", secretEnv(t))
	if cfg.Server.Listen != ":3000" || cfg.Room.MaxParticipants != 8 || !cfg.Room.HostReelection {
		t.Fatalf("unexpected defaults: %+v", cfg.Server)
	}
	if cfg.TURN.CredentialTTL.Std() != 12*time.Hour || cfg.Auth.JWT.TTL.Std() != time.Hour || cfg.Auth.Token.MaxTTL.Std() != 7*24*time.Hour {
		t.Fatalf("unexpected TTL defaults: %v %v %v", cfg.TURN.CredentialTTL, cfg.Auth.JWT.TTL, cfg.Auth.Token.MaxTTL)
	}
	if !hasWarning(warns, LevelInfo, "", "no configuration file") {
		t.Errorf("missing INFO about the absent config file: %v", warns)
	}
}

func TestLoadRequiresSecret(t *testing.T) {
	_, _, err := Load("", nil)
	if err == nil || !strings.Contains(err.Error(), "auth.secret") {
		t.Fatalf("want an auth.secret error, got %v", err)
	}
}

func TestLoadDevFixture(t *testing.T) {
	cfg, warns := mustLoad(t, "testdata/dev.yaml")
	// Contract with the later tasks ([05] 1.5, P1-T17, P1-T19): dev server on :3000,
	// API key "test-key", metrics on 127.0.0.1:9100.
	if cfg.Server.Listen != "127.0.0.1:3000" || cfg.Log.Level != "debug" || cfg.Log.Format != "text" ||
		cfg.Room.IdleTTL.Std() != 30*time.Second || len(cfg.TURN.StunURLs) != 0 {
		t.Fatalf("dev.yaml not applied: %+v", cfg.Server)
	}
	if len(cfg.API.Keys) != 1 || cfg.API.Keys[0].Name != "dev" || !cfg.API.Keys[0].Key.Equal("test-key") {
		t.Fatalf("dev API key: %+v", cfg.API.Keys)
	}
	if m := cfg.Observability.Metrics; !m.Enabled || m.Listen != "127.0.0.1:9100" {
		t.Fatalf("dev metrics: %+v", m)
	}
	// /api/v1/meetings must answer 403 with the dev key ([05] P1-T17): api.disabled keeps its default.
	if !reflect.DeepEqual(cfg.API.Disabled, []string{"token", "meetings"}) {
		t.Fatalf("api.disabled = %v", cfg.API.Disabled)
	}
	if !hasWarning(warns, LevelWarn, "api.keys[0].key", "") {
		t.Errorf("the trivial test-key must load with a WARN: %v", warns)
	}
}

func TestLoadFullFixture(t *testing.T) {
	cfg, warns := mustLoad(t, "testdata/full.yaml",
		"AEDES_TEST_AUTH_SECRET="+randHex(t, 32),
		"AEDES_TEST_OIDC_SECRET="+randHex(t, 16),
		"AEDES_TEST_TURN_SECRET="+randHex(t, 32),
	)
	checks := []struct {
		name string
		ok   bool
	}{
		{"server", cfg.Server.Listen == "0.0.0.0:9090" && cfg.Server.TLS.CertFile != "" && len(cfg.Server.TrustedProxies) == 2 && cfg.Server.ShutdownTimeout.Std() == 20*time.Second},
		{"http", len(cfg.HTTP.IPAllow) == 2 && !cfg.HTTP.Compression && cfg.HTTP.CORS.Origins[0] == "https://app.example.com"},
		{"auth", len(cfg.Auth.HostUsers) == 2 && cfg.Auth.HostUsers[0].AllowedRooms[1] == "retro" && cfg.Auth.JWT.TTL.Std() == 2*time.Hour && cfg.Auth.Token.MaxTTL.Std() == 72*time.Hour},
		{"oidc", cfg.Auth.OIDC.Enabled && cfg.Auth.OIDC.Required && cfg.Auth.OIDC.ClientSecret.IsSet()},
		{"access", len(cfg.Access.Rules) == 2 && cfg.Access.HostProtected && cfg.Access.Rules[0].Mode[0] == "password" && cfg.Access.Rules[0].Match == "board-*" && cfg.Access.Rules[0].PasswordHash.IsSet()},
		{"turn", len(cfg.TURN.TURNURLs) == 2 && cfg.TURN.ForceRelay && cfg.TURN.CredentialTTL.Std() == 6*time.Hour},
		{"room", cfg.Room.MaxParticipants == 4 && !cfg.Room.UniqueNames && cfg.Room.Breakout.MaxRooms == 5 && cfg.Room.Whiteboard.MaxBytes == 8<<20 && cfg.Room.TimeLimit.Std() == 90*time.Minute},
		{"signaling", cfg.Signaling.PingInterval.Std() == 15*time.Second && cfg.Signaling.OutboundQueue.Messages == 256},
		{"ratelimit", cfg.RateLimit.HTTP.Login.Max == 3 && cfg.RateLimit.HTTP.Login.Window.Std() == 10*time.Minute && cfg.RateLimit.WS.ViolationsMax == 50},
		{"api", len(cfg.API.Keys) == 1 && cfg.API.Keys[0].Name == "ci" && cfg.API.ShowActiveRooms && cfg.API.ActiveRoomsAuth == "required"},
		{"webhook", cfg.Webhook.Enabled && cfg.Webhook.Workers == 2 && cfg.Webhook.MaxAttempts == 6},
		{"integrations", cfg.Integrations.Slack.Enabled && cfg.Integrations.Mattermost.Commands[0] == "aedes"},
		{"notify", cfg.Notify.Email.SMTP.Port == 465 && cfg.Notify.Email.To[0] == "ops@example.com"},
		{"gif", cfg.GIF.Enabled && cfg.GIF.Limit == 12 && cfg.GIF.ContentFilter == "high"},
		{"geoip", cfg.GeoIP.Enabled && strings.Contains(cfg.GeoIP.URLTemplate, "{ip}")},
		{"observability", cfg.Observability.Metrics.Enabled && cfg.Observability.Sentry.TracesSampleRate == 0.1},
		{"links", cfg.Survey.URL == "https://survey.example.com/default" && cfg.Redirect.Enabled && cfg.Stats.Enabled},
		{"brand", cfg.Brand.DefaultLanguage == "pt-BR" && cfg.Brand.App.Title == "Example: meetings" && !cfg.Brand.HTML.Injection && cfg.Brand.OG["title"] == "Example Meet"},
		{"themes+buttons", cfg.Themes.Default == "light" && cfg.Themes.Presets["ocean"]["--accent-primary"] == "#1d6fa5" && !cfg.Buttons.Main["pip"] && cfg.Buttons.AI["chat"]},
	}
	for _, c := range checks {
		if !c.ok {
			t.Errorf("section %s not loaded as written in full.yaml", c.name)
		}
	}
	// full.yaml sets every key, including the ones the code does not read yet: those, and
	// only those, warn (see TestUnsupportedKeysWarnOnlyWhenSet).
	for _, w := range warns {
		unsupported := strings.Contains(w.Msg, "not yet supported") &&
			(w.Key == "auth.oidc.allowed_redirect_hosts" || w.Key == "turn.realm" || w.Key == "room.ban_by_ip")
		if w.Level == LevelWarn && !unsupported {
			t.Errorf("unexpected warning for a clean config: %s", w)
		}
	}
}

// The e2e harness config of the frontend must stay loadable by the schema. It logs at debug: the log attached to a failed
// E2E test carries the session and close events (P4-T20).
func TestLoadE2EConfig(t *testing.T) {
	path := filepath.Join("..", "..", "..", "frontend", "tests", "e2e", "config.e2e.yaml")
	if _, err := os.Stat(path); err != nil {
		t.Skipf("e2e config not present: %v", err)
	}
	cfg, _ := mustLoad(t, path, secretEnv(t), "AEDES_SERVER_PUBLIC_URL=http://127.0.0.1:3100")
	if cfg.Server.Listen != "127.0.0.1:3100" || cfg.Server.ShutdownTimeout.Std() != 5*time.Second ||
		cfg.Log.Level != "debug" || cfg.Room.MaxParticipants != 8 || cfg.Room.IdleTTL.Std() != time.Minute ||
		len(cfg.TURN.StunURLs) != 0 || cfg.Server.PublicURL != "http://127.0.0.1:3100" {
		t.Fatalf("e2e config misread: %+v", cfg.Server)
	}
}

// docker/config.example.yaml is the annotated reference config: it must load
// and validate once the secrets it expects from the environment are supplied.
func TestLoadDockerExample(t *testing.T) {
	path := filepath.Join("..", "..", "..", "docker", "config.example.yaml")
	if _, err := os.Stat(path); err != nil {
		t.Skipf("example config not present: %v", err)
	}
	cfg, _ := mustLoad(t, path,
		"AEDES_AUTH_SECRET="+randHex(t, 32),
		"AEDES_TURN_SECRET="+randHex(t, 32),
	)
	if len(cfg.TURN.TURNURLs) == 0 || !cfg.TURN.Secret.IsSet() {
		t.Fatalf("example config should wire coturn: %+v", cfg.TURN)
	}
}

// Without the secrets the example expects from the environment, loading must fail loudly.
func TestLoadDockerExampleNeedsItsSecrets(t *testing.T) {
	path := filepath.Join("..", "..", "..", "docker", "config.example.yaml")
	if _, err := os.Stat(path); err != nil {
		t.Skipf("example config not present: %v", err)
	}
	_, _, err := Load(path, nil)
	if err == nil || !strings.Contains(err.Error(), "auth.secret") || !strings.Contains(err.Error(), "turn.secret") {
		t.Fatalf("want errors for auth.secret and turn.secret, got %v", err)
	}
}

func TestLoadInvalidFixtures(t *testing.T) {
	cases := []struct {
		file string
		want []string
	}{
		{"weak_secret.yaml", []string{"auth.secret", "placeholder"}},
		{"short_secret.yaml", []string{"auth.secret", "at least 32"}},
		{"low_entropy.yaml", []string{"auth.secret", "too little entropy"}},
		{"repeated_pattern.yaml", []string{"auth.secret", "repeats"}},
		{"mirotalk_default.yaml", []string{"auth.secret", "placeholder"}},
		{"unknown_key.yaml", []string{"server.lisen", "room.polls.maxx"}},
		{"merge_key.yaml", []string{"room.<<", "merge keys are not supported"}},
		{"access_rule_plain_password.yaml", []string{"access.rules[0].password: unknown key"}},
		{"access_default_password.yaml", []string{"access.default.mode", "use a rule with password_hash"}},
		{"access_rule_glob.yaml", []string{"access.rules[0].match", "only '*' is a wildcard", "auth.host_users[0].allowed_rooms[0]"}},
		{"bad_duration.yaml", []string{"room.idle_ttl", "invalid duration", "line 4"}},
		{"default_host_user.yaml", []string{"auth.host_users[0]", "default host credentials"}},
		{"not_a_mapping.yaml", []string{"top level must be a mapping"}},
		{"oidc_lists.yaml", []string{"auth.oidc.required_groups[1]", "duplicate entry", "auth.oidc.required_groups[2]", "non-empty", "auth.oidc.groups_claim", "auth.oidc.allowed_endpoint_hosts[0]", "auth.oidc.allowed_endpoint_hosts[1]", "bare host name"}},
		{"multiple.yaml", []string{"auth.secret", "server.listen", "log.level", "turn.secret", "webhook.url", "webhook.secret", "auth.host_users[0]"}},
	}
	for _, tc := range cases {
		t.Run(tc.file, func(t *testing.T) {
			cfg, _, err := Load(filepath.Join("testdata", "invalid", tc.file), nil)
			if err == nil || cfg != nil {
				t.Fatalf("Load succeeded (cfg=%v) for an invalid file", cfg != nil)
			}
			var ce *Error
			if !errors.As(err, &ce) {
				t.Fatalf("error is %T, want *Error", err)
			}
			for _, w := range tc.want {
				if !strings.Contains(err.Error(), w) {
					t.Errorf("error misses %q:\n%v", w, err)
				}
			}
		})
	}
}

func TestLoadReportsEveryError(t *testing.T) {
	_, _, err := Load(filepath.Join("testdata", "invalid", "multiple.yaml"), nil)
	var ce *Error
	if !errors.As(err, &ce) || len(ce.Errs) < 7 {
		t.Fatalf("want at least 7 independent errors, got %v", err)
	}
	var fe *FieldError
	if !errors.As(err, &fe) {
		t.Fatal("errors.As cannot reach a *FieldError through Error.Unwrap")
	}
}

func TestLoadUnknownKeyReportsFullPath(t *testing.T) {
	_, _, err := Load(filepath.Join("testdata", "invalid", "unknown_key.yaml"), nil)
	msg := errorText(err)
	for _, want := range []string{"server.lisen: unknown key", "room.polls.maxx: unknown key"} {
		if !strings.Contains(msg, want) {
			t.Errorf("missing %q in:\n%s", want, msg)
		}
	}
}

func TestLoadMissingFile(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "nope.yaml")
	if _, _, err := Load(missing, []string{secretEnv(t)}); err == nil {
		t.Fatal("an explicit --config that does not exist must fail")
	}
	if _, _, err := Load("", []string{secretEnv(t), "AEDES_CONFIG=" + missing}); err == nil {
		t.Fatal("AEDES_CONFIG pointing nowhere must fail")
	}
}

func TestLoadConfigPathFromEnv(t *testing.T) {
	p := writeFile(t, "c.yaml", "room:\n  max_participants: 3\n")
	cfg, _ := mustLoad(t, "", "AEDES_CONFIG="+p, secretEnv(t))
	if cfg.Room.MaxParticipants != 3 {
		t.Fatalf("AEDES_CONFIG ignored: %d", cfg.Room.MaxParticipants)
	}
}

func TestLoadEmptyAndMultiDocument(t *testing.T) {
	cfg, _ := mustLoad(t, writeFile(t, "empty.yaml", "# nothing\n"), secretEnv(t))
	if cfg.Room.MaxParticipants != 8 {
		t.Fatal("empty file must leave the defaults")
	}
	_, _, err := Load(writeFile(t, "two.yaml", "log:\n  level: info\n---\nlog:\n  level: debug\n"), []string{secretEnv(t)})
	if err == nil || !strings.Contains(err.Error(), "more than one YAML document") {
		t.Fatalf("multi-document file accepted: %v", err)
	}
}

func TestLoadYAMLSyntaxAndTypeErrors(t *testing.T) {
	cases := map[string]string{
		"syntax":      "room: [unclosed\n",
		"wrong type":  "room:\n  max_participants: many\n",
		"duplicate":   "room:\n  max_participants: 2\n  max_participants: 3\n",
		"scalar-map":  "server: 12\n",
		"quoted-int":  "room:\n  max_participants: \"8\"\n",
		"bad boolean": "room:\n  lobby_default: maybe\n",
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			if _, _, err := Load(writeFile(t, "c.yaml", body), []string{secretEnv(t)}); err == nil {
				t.Fatal("expected an error")
			}
		})
	}
}

func TestLoadInterpolation(t *testing.T) {
	cases := []struct {
		name string
		yaml string
		env  []string
		got  func(*Config) any
		want any
		warn string
	}{
		{"plain var", "server:\n  public_url: ${PUB}\n", []string{"PUB=https://a.example.com"}, func(c *Config) any { return c.Server.PublicURL }, "https://a.example.com", ""},
		{"default used when unset", "server:\n  public_url: ${PUB:-https://d.example.com}\n", nil, func(c *Config) any { return c.Server.PublicURL }, "https://d.example.com", ""},
		{"default used when empty", "server:\n  public_url: ${PUB:-https://d.example.com}\n", []string{"PUB="}, func(c *Config) any { return c.Server.PublicURL }, "https://d.example.com", ""},
		{"var wins over default", "server:\n  public_url: ${PUB:-https://d.example.com}\n", []string{"PUB=https://v.example.com"}, func(c *Config) any { return c.Server.PublicURL }, "https://v.example.com", ""},
		{"embedded in text", "survey:\n  url: https://s.example.com/${P}/x\n", []string{"P=abc"}, func(c *Config) any { return c.Survey.URL }, "https://s.example.com/abc/x", ""},
		{"value with hash and colon", "brand:\n  app:\n    title: ${T}\n", []string{"T=a: b # c"}, func(c *Config) any { return c.Brand.App.Title }, "a: b # c", ""},
		{"escape", "brand:\n  app:\n    title: \"$${NOT_A_VAR}\"\n", nil, func(c *Config) any { return c.Brand.App.Title }, "${NOT_A_VAR}", ""},
		{"lone dollar kept", "brand:\n  app:\n    title: \"cost $5\"\n", nil, func(c *Config) any { return c.Brand.App.Title }, "cost $5", ""},
		{"unset is empty with warning", "brand:\n  app:\n    title: x${MISSING}y\n", nil, func(c *Config) any { return c.Brand.App.Title }, "xy", "MISSING"},
		{"expands into an int field", "room:\n  max_participants: \"${N}\"\n", []string{"N=5"}, func(c *Config) any { return c.Room.MaxParticipants }, 5, ""},
		{"expands into a bool field", "room:\n  lobby_default: \"${B:-true}\"\n", nil, func(c *Config) any { return c.Room.LobbyDefault }, true, ""},
		{"expands into a duration field", "room:\n  idle_ttl: ${D:-90s}\n", nil, func(c *Config) any { return c.Room.IdleTTL.Std() }, 90 * time.Second, ""},
		{"inside a list", "turn:\n  stun_urls: [\"stun:${H}:3478\"]\n", []string{"H=stun.example.com"}, func(c *Config) any { return c.TURN.StunURLs[0] }, "stun:stun.example.com:3478", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg, warns := mustLoad(t, writeFile(t, "c.yaml", tc.yaml), append(tc.env, secretEnv(t))...)
			if got := tc.got(cfg); got != tc.want {
				t.Fatalf("got %#v, want %#v", got, tc.want)
			}
			if tc.warn != "" && !hasWarning(warns, LevelWarn, "brand.app.title", tc.warn) {
				t.Errorf("missing warning about %s: %v", tc.warn, warns)
			}
		})
	}
}

func TestLoadInterpolationErrors(t *testing.T) {
	for _, body := range []string{
		"server:\n  public_url: ${UNCLOSED\n",
		"server:\n  public_url: ${1BAD}\n",
		"server:\n  public_url: ${}\n",
	} {
		if _, _, err := Load(writeFile(t, "c.yaml", body), []string{secretEnv(t)}); err == nil {
			t.Errorf("accepted %q", body)
		}
	}
}

func TestLoadInterpolationDoesNotTouchKeys(t *testing.T) {
	// A key that looks like a variable is an unknown key, not an expansion.
	_, _, err := Load(writeFile(t, "c.yaml", "\"${X}\": 1\n"), []string{"X=room", secretEnv(t)})
	if err == nil || !strings.Contains(err.Error(), "unknown key") {
		t.Fatalf("want unknown key, got %v", err)
	}
}

func TestLoadPrecedence(t *testing.T) {
	yamlPath := writeFile(t, "c.yaml", "room:\n  max_participants: 5\nserver:\n  listen: 127.0.0.1:1111\nlog:\n  level: warn\n")
	env := []string{secretEnv(t)}

	cfg, _ := mustLoad(t, yamlPath, env...)
	if cfg.Room.MaxParticipants != 5 {
		t.Fatalf("YAML must beat defaults: %d", cfg.Room.MaxParticipants)
	}

	// Legacy MiroTalk env does not override a key the YAML sets...
	cfg, _ = mustLoad(t, yamlPath, append(env, "ROOM_MAX_PARTICIPANTS=7")...)
	if cfg.Room.MaxParticipants != 5 {
		t.Fatalf("legacy env overrode the YAML: %d", cfg.Room.MaxParticipants)
	}
	// ... AEDES_* does, and also beats legacy env.
	cfg, _ = mustLoad(t, yamlPath, append(env, "ROOM_MAX_PARTICIPANTS=7", "AEDES_ROOM_MAX_PARTICIPANTS=3")...)
	if cfg.Room.MaxParticipants != 3 {
		t.Fatalf("AEDES_* must win: %d", cfg.Room.MaxParticipants)
	}
	// Flags beat AEDES_* and the YAML.
	cfg, _, err := LoadWithFlags(yamlPath, append(env, "AEDES_SERVER_LISTEN=127.0.0.1:2222", "AEDES_LOG_LEVEL=error"),
		Flags{Listen: "127.0.0.1:3333", LogLevel: "debug"})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Server.Listen != "127.0.0.1:3333" || cfg.Log.Level != "debug" {
		t.Fatalf("flags must win: %s %s", cfg.Server.Listen, cfg.Log.Level)
	}
	// Without flags the environment wins over the YAML.
	cfg, _ = mustLoad(t, yamlPath, append(env, "AEDES_SERVER_LISTEN=127.0.0.1:2222")...)
	if cfg.Server.Listen != "127.0.0.1:2222" {
		t.Fatalf("AEDES_* must beat YAML: %s", cfg.Server.Listen)
	}
}

func TestLoadFlagsAreValidated(t *testing.T) {
	_, _, err := LoadWithFlags("", []string{secretEnv(t)}, Flags{LogLevel: "loud", Listen: "nope"})
	msg := errorText(err)
	if !strings.Contains(msg, "log.level") || !strings.Contains(msg, "server.listen") {
		t.Fatalf("flag values must be validated: %v", err)
	}
}

func TestLoadDeprecatedKeyAliases(t *testing.T) {
	body := "auth:\n  host_protected: true\n  user_auth: true\n  host_users: \"alice:0e3f9a1c77d4\"\nroom:\n  presenter_reelection: false\n"
	cfg, warns := mustLoad(t, writeFile(t, "c.yaml", body), secretEnv(t))
	if !cfg.Access.HostProtected || !cfg.Access.UserAuth || cfg.Room.HostReelection {
		t.Fatalf("aliases not applied: %+v %+v", cfg.Access, cfg.Room.HostReelection)
	}
	for _, key := range []string{"auth.host_protected", "auth.user_auth", "room.presenter_reelection"} {
		if !hasWarning(warns, LevelWarn, key, "deprecated") {
			t.Errorf("no deprecation warning for %s", key)
		}
	}

	// The canonical key wins when both are present.
	body = "room:\n  host_reelection: true\n  presenter_reelection: false\n"
	cfg, warns = mustLoad(t, writeFile(t, "c.yaml", body), secretEnv(t))
	if !cfg.Room.HostReelection || !hasWarning(warns, LevelWarn, "room.presenter_reelection", "ignored") {
		t.Fatalf("canonical key must win: %v %v", cfg.Room.HostReelection, warns)
	}
}

func TestLoadAPIKeySecretIsNormalised(t *testing.T) {
	secret := randHex(t, 24)
	t.Run("alone", func(t *testing.T) {
		cfg, warns := mustLoad(t, writeFile(t, "c.yaml", "api:\n  key_secret: "+secret+"\n"), secretEnv(t))
		if len(cfg.API.Keys) != 1 || cfg.API.Keys[0].Name != "default" || !cfg.API.Keys[0].Key.Equal(secret) || cfg.API.KeySecret != "" {
			t.Fatalf("not normalised: %+v", cfg.API)
		}
		if !hasWarning(warns, LevelWarn, "api.key_secret", "deprecated") {
			t.Errorf("missing deprecation warning: %v", warns)
		}
	})
	t.Run("merged with keys", func(t *testing.T) {
		body := "api:\n  key_secret: " + secret + "\n  keys:\n    - {name: ci, key: " + randHex(t, 24) + "}\n"
		cfg, warns := mustLoad(t, writeFile(t, "c.yaml", body), secretEnv(t))
		if len(cfg.API.Keys) != 2 || cfg.API.Keys[1].Name != "default" {
			t.Fatalf("not merged: %+v", cfg.API.Keys)
		}
		if !hasWarning(warns, LevelWarn, "api.key_secret", "both set") {
			t.Errorf("merge must warn: %v", warns)
		}
	})
	t.Run("name collision is an error", func(t *testing.T) {
		body := "api:\n  key_secret: " + secret + "\n  keys:\n    - {name: default, key: " + randHex(t, 24) + "}\n"
		if _, _, err := Load(writeFile(t, "c.yaml", body), []string{secretEnv(t)}); err == nil || !strings.Contains(err.Error(), "duplicate key name") {
			t.Fatalf("want duplicate key name, got %v", err)
		}
	})
}

func TestLoadSecretsNeverLeak(t *testing.T) {
	authSecret := randHex(t, 32)
	cfg, warns := mustLoad(t, "testdata/full.yaml",
		"AEDES_TEST_AUTH_SECRET="+authSecret,
		"AEDES_TEST_OIDC_SECRET="+randHex(t, 16),
		"AEDES_TEST_TURN_SECRET="+randHex(t, 32),
		"AEDES_WEBHOOK_SECRET="+randHex(t, 32),
	)
	secrets := []string{cfg.Auth.Secret.Reveal(), cfg.Auth.OIDC.ClientSecret.Reveal(), cfg.TURN.Secret.Reveal(),
		cfg.Webhook.Secret.Reveal(), cfg.API.Keys[0].Key.Reveal(), cfg.Integrations.Slack.SigningSecret.Reveal(),
		cfg.Integrations.Mattermost.Token.Reveal(), string(cfg.Auth.HostUsers[0].Password), string(cfg.Notify.Email.SMTP.Password)}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	logger.Info("config loaded", "auth_secret", cfg.Auth.Secret, "config", cfg)
	LogWarnings(context.Background(), logger, warns)
	asJSON, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	asYAML, err := yaml.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	renderings := map[string]string{
		"%v":   fmt.Sprintf("%v", cfg),
		"%+v":  fmt.Sprintf("%+v", cfg),
		"%#v":  fmt.Sprintf("%#v", cfg),
		"json": string(asJSON),
		"yaml": string(asYAML),
		"slog": logBuf.String(),
	}
	for name, out := range renderings {
		for _, s := range secrets {
			if s != "" && strings.Contains(out, s) {
				t.Errorf("%s rendering leaks a secret", name)
			}
		}
		if name != "slog" && !strings.Contains(out, "[redacted]") {
			t.Errorf("%s rendering has no [redacted] marker", name)
		}
	}
	for _, w := range warns {
		for _, s := range secrets {
			if s != "" && strings.Contains(w.String(), s) {
				t.Errorf("warning %q leaks a secret", w.Key)
			}
		}
	}
}

func TestLoadYAMLTypeErrorsDoNotEchoValues(t *testing.T) {
	_, _, err := Load(writeFile(t, "c.yaml", "room:\n  max_participants: lots-SENTINEL\n"), []string{secretEnv(t)})
	if err == nil {
		t.Fatal("expected an error")
	}
	if strings.Contains(err.Error(), "SENTINEL") {
		t.Fatalf("decoder error echoes the value: %v", err)
	}
	if !strings.Contains(err.Error(), "room.max_participants") {
		t.Fatalf("decoder error does not name the key: %v", err)
	}
}

func TestLoadErrorsNeverEchoSecrets(t *testing.T) {
	weak := "Tr0ub4dor-but-short"
	_, _, err := Load("", []string{"AEDES_AUTH_SECRET=" + weak, "AEDES_WEBHOOK_ENABLED=true", "AEDES_WEBHOOK_URL=https://x.example.com", "AEDES_WEBHOOK_SECRET=ab"})
	if err == nil {
		t.Fatal("expected errors")
	}
	if strings.Contains(err.Error(), weak) || strings.Contains(err.Error(), "=ab") {
		t.Fatalf("an error message echoes a secret:\n%v", err)
	}
}

// Every default that a specification states, with the section that states it.
func TestLoadDefaultsFollowSpec(t *testing.T) {
	cfg, _ := mustLoad(t, "", secretEnv(t))
	min := func(n int) Duration { return Duration(time.Duration(n) * time.Minute) }
	cases := []struct {
		key  string
		got  any
		want any
		src  string
	}{
		{"server.listen", cfg.Server.Listen, ":3000", "[05] 1.5 and Appendix C (dev server and P6-T01 image on :3000)"},
		{"server.shutdown_timeout", cfg.Server.ShutdownTimeout, Duration(10 * time.Second), "[01] 3.9 (hard exit at t+10 s)"},
		{"auth.jwt.ttl", cfg.Auth.JWT.TTL, Duration(time.Hour), "[01] 4.3"},
		{"auth.jwt.audience", cfg.Auth.JWT.Audience, "aedes", "[01] 4.1"},
		{"auth.token.max_ttl", cfg.Auth.Token.MaxTTL, Duration(7 * 24 * time.Hour), "[01] 4.3"},
		{"auth.oidc.scopes", cfg.Auth.OIDC.Scopes, []string{"openid", "profile", "email"}, "[01] 4.1"},
		{"auth.oidc.required_groups", len(cfg.Auth.OIDC.RequiredGroups), 0, "no group check unless configured"},
		{"auth.oidc.groups_claim", cfg.Auth.OIDC.GroupsClaim, "", "empty means the \"groups\" claim (applied by auth.NewOIDC)"},
		{"auth.oidc.allowed_endpoint_hosts", len(cfg.Auth.OIDC.AllowedEndpointHosts), 0, "IdP endpoints must share the issuer host unless listed"},
		{"access.default.mode", cfg.Access.Default.Mode, []string{"open"}, "[01] 4.2"},
		{"access.allow_create_for_auth_users", cfg.Access.AllowCreateForAuthUsers, true, "[01] 4.2 (Source oidc may create a host-protected room)"},
		{"turn.credential_ttl", cfg.TURN.CredentialTTL, Duration(12 * time.Hour), "[01] 4.4"},
		{"turn.stun_urls", len(cfg.TURN.StunURLs), 0, "no third party by default"},
		{"room.max_participants", cfg.Room.MaxParticipants, 8, "[01] 6.3"},
		{"room.unique_names", cfg.Room.UniqueNames, true, "[01] 6.3"},
		{"room.idle_ttl", cfg.Room.IdleTTL, min(1), "[01] 3.x reaper (60 s)"},
		{"room.reaper_interval", cfg.Room.ReaperInterval, Duration(15 * time.Second), "[01] 3.x reaper"},
		{"room.first_joiner_presenter", cfg.Room.FirstJoinerPresenter, true, "[01] 3.6 step 4"},
		{"room.host_reelection", cfg.Room.HostReelection, true, "[01] 6.3"},
		{"room.bans_max", cfg.Room.BansMax, 500, "[01] 6.3"},
		{"room.ban_by_ip", cfg.Room.BanByIP, false, "[01] OQ-4 (off by default)"},
		{"room.hub_queue", cfg.Room.HubQueue, 1024, "[01] 3.x hub (cap room.hub_queue default 1024)"},
		{"room.polls.max", cfg.Room.Polls.Max, 20, "[02] 5.15 (<= 20 polls/room)"},
		{"room.polls.options_max", cfg.Room.Polls.OptionsMax, 10, "[02] 5.15 (2..10 options)"},
		{"room.breakout.enabled", cfg.Room.Breakout.Enabled, true, "[02] session.welcome example (features.breakout true, limits.breakoutMaxRooms 20)"},
		{"room.expose_client_info", cfg.Room.ExposeClientInfo, true, "[02] PeerInfo.Client (omitted only when false); parity P1 peer info"},
		{"gif.limit", cfg.GIF.Limit, 24, "[04] GifLimit (default 24, max 50)"},
		{"gif.content_filter", cfg.GIF.ContentFilter, "high", "[04] /api/v1/gif/search"},
		{"webhook.timeout", cfg.Webhook.Timeout, Duration(5 * time.Second), "[04] webhook delivery (per-attempt timeout 5 s)"},
		{"ratelimit.http.ws_upgrade", cfg.RateLimit.HTTP.WSUpgrade, Rate{30, min(1), 10}, "[02] 1.1 (30/min burst 10)"},
		{"room.breakout.max_rooms", cfg.Room.Breakout.MaxRooms, 20, "[01] 6.3"},
		{"room.breakout.max_minutes", cfg.Room.Breakout.MaxMinutes, 240, "[01] 6.3"},
		{"room.annotations.max_shapes", cfg.Room.Annotations.MaxShapes, 500, "[01] 6.3"},
		{"room.annotations.max_texts", cfg.Room.Annotations.MaxTexts, 200, "[01] 6.3"},
		{"room.whiteboard.max_bytes", cfg.Room.Whiteboard.MaxBytes, 16 << 20, "[01] RK-4"},
		{"room.whiteboard.max_object_bytes", cfg.Room.Whiteboard.MaxObjectBytes, 524288, "[02] 1.5 (maxWbObjectBytes)"},
		{"room.whiteboard.max_objects", cfg.Room.Whiteboard.MaxObjects, 5000, "[02] 1.5 (WbObjectsMax)"},
		{"signaling.ping_interval", cfg.Signaling.PingInterval, Duration(15 * time.Second), "[01] 3.5"},
		{"signaling.pong_timeout", cfg.Signaling.PongTimeout, Duration(10 * time.Second), "[01] 3.5"},
		{"signaling.write_timeout", cfg.Signaling.WriteTimeout, Duration(10 * time.Second), "[01] 3.5"},
		{"signaling.resume_grace", cfg.Signaling.ResumeGrace, Duration(30 * time.Second), "[01] 3.5"},
		{"signaling.outbound_queue", cfg.Signaling.OutboundQueue, QueueConfig{Messages: 512, Bytes: 4 << 20}, "[01] 3.5"},
		{"signaling.max_frame_bytes", cfg.Signaling.MaxFrameBytes, 1_064_960, "[02] 1.5"},
		{"signaling.max_conns_per_ip", cfg.Signaling.MaxConnsPerIP, 20, "[01] 3.5"},
		{"signaling.ticket_bind_ip", cfg.Signaling.TicketBindIP, true, "[04] connect-token"},
		{"signaling.compression", cfg.Signaling.Compression, "disabled", "[02] 1.6"},
		{"signaling.allow_missing_origin", cfg.Signaling.AllowMissingOrigin, false, "[01] 4.5"},
		{"server.maintenance", cfg.Server.Maintenance, false, "[05] P6-T11 (opt-in maintenance page)"},
		{"observability.sentry.environment", cfg.Observability.Sentry.Environment, "production", "[05] P6-T11 (Sentry environment tag)"},
		{"ratelimit.http.login", cfg.RateLimit.HTTP.Login, Rate{5, min(1), 5}, "[01] 4.5 (5/min burst 5)"},
		{"ratelimit.http.connect_token", cfg.RateLimit.HTTP.ConnectToken, Rate{20, min(1), 10}, "[01] 4.5, [04] (20/min burst 10)"},
		{"ratelimit.http.service_tokens", cfg.RateLimit.HTTP.ServiceTokens, Rate{10, min(1), 10}, "[01] 4.5 (10/min)"},
		{"ratelimit.http.api", cfg.RateLimit.HTTP.API, Rate{60, min(1), 60}, "[01] 4.5 (60/min per key+IP)"},
		{"ratelimit.http.gif", cfg.RateLimit.HTTP.GIF, Rate{30, min(1), 30}, "[01] 4.5 (30/min)"},
		{"ratelimit.http.is_room_active", cfg.RateLimit.HTTP.IsRoomActive, Rate{30, min(1), 30}, "[01] 4.5 (30/min)"},
		{"ratelimit.http.test", cfg.RateLimit.HTTP.Test, Rate{5, min(1), 5}, "[04] (test bucket, 5/min)"},
		{"ratelimit.ws.bytes_per_second", cfg.RateLimit.WS.BytesPerSecond, 512 << 10, "[01] 3.5"},
		{"ratelimit.ws.burst_bytes", cfg.RateLimit.WS.BurstBytes, 8 << 20, "[01] 3.5"},
		{"ratelimit.ws.violations", [2]any{cfg.RateLimit.WS.ViolationsMax, cfg.RateLimit.WS.ViolationWindow}, [2]any{100, min(1)}, "[01] 3.5 (>100 violations / 60 s)"},
		{"api.disabled", cfg.API.Disabled, []string{"token", "meetings"}, "[01] 4.5, [04] (default [token, meetings])"},
		{"api.enabled", cfg.API.Enabled, true, "[05] P1-T17 verify (stats answers with the dev key)"},
		{"webhook.max_attempts", cfg.Webhook.MaxAttempts, 6, "[01] 6.3"},
		{"webhook.queue_size", cfg.Webhook.QueueSize, 1000, "[01] 6.3"},
		{"webhook.workers", cfg.Webhook.Workers, 4, "[01] 3.x (webhook.dispatcher workers default 4)"},
		{"webhook.events", cfg.Webhook.Events, []string{"join", "disconnect"}, "[04] (join/disconnect payload compatibility; room.created and others opt-in)"},
		{"webhook.enabled", cfg.Webhook.Enabled, false, "[01] 6.3"},
		{"webhook.allow_private_networks", cfg.Webhook.AllowPrivateNetworks, false, "[03] 3.9 (SSRF protection on outbound requests: private networks denied unless the operator opts in)"},
		// [03] 2.2 reference block (P3-T01). The gateway itself is off by default (conservative: no third party).
		{"ai.enabled", cfg.AI.Enabled, false, "conservative: the [03] 2.2 example shows true, but no AI endpoint is contacted unless configured"},
		{"ai.request_timeout_seconds", cfg.AI.RequestTimeoutSeconds, 60, "[03] 2.2"},
		{"ai.max_stream_seconds", cfg.AI.MaxStreamSeconds, 300, "[03] 2.2"},
		{"ai.stream_idle_timeout_seconds", cfg.AI.StreamIdleTimeoutSeconds, 60, "[03] 2.2"},
		{"ai.max_context_messages", cfg.AI.MaxContextMessages, 20, "[03] 2.2"},
		{"ai.max_message_chars", cfg.AI.MaxMessageChars, 8000, "[03] 2.2"},
		{"ai.max_meeting_instructions_chars", cfg.AI.MaxMeetingInstructionsChars, 2000, "[03] 2.2"},
		{"ai.log_content", cfg.AI.LogContent, false, "[03] 2.2 (never true in production)"},
		{"ai.expose_upstream_errors", cfg.AI.ExposeUpstreamErrors, "byok_only", "[03] 2.2"},
		{"ai.hot_reload", cfg.AI.HotReload, false, "[03] 2.2"},
		{"ai.hot_reload_poll_seconds", cfg.AI.HotReloadPollSeconds, 0, "[03] 2.2 (0 = SIGHUP only)"},
		{"ai.byok.enabled", cfg.AI.BYOK.IsEnabled(), false, "[03] 2.2"},
		{"ai.allow_user_custom_providers", *cfg.AI.AllowUserCustomProviders, false, "[03] 2.5 V7 (alias of byok.enabled)"},
		{"ai.byok.deny_private_networks", cfg.AI.BYOK.DenyPrivate(), true, "[03] 2.2"},
		{"ai.byok.allow_http", cfg.AI.BYOK.AllowHTTP, false, "[03] 2.2"},
		{"ai.byok.allowed_ports", cfg.AI.BYOK.AllowedPorts, []int{443}, "[03] 2.2"},
		{"ai.byok.max_key_length", cfg.AI.BYOK.MaxKeyLength, 512, "[03] 2.2"},
		{"ai.byok.models_probe", cfg.AI.BYOK.ProbeModels(), true, "[03] 2.2"},
		{"ai.byok.default_headers", len(cfg.AI.BYOK.DefaultHeaders), 0, "no operator header unless configured ([03] 2.2 shows X-Title only as an example)"},
		{"ai.rate_limits.per_peer", cfg.AI.RateLimits.PerPeer, Bucket{Rate: 6, Burst: 3, ConcurrentStreams: 2}, "[03] 2.2 (= [02] ai.request 6/min burst 3)"},
		{"ai.rate_limits.per_room", cfg.AI.RateLimits.PerRoom, Bucket{Rate: 60, Burst: 10, ConcurrentStreams: 4, MaxOutputTokensPerHour: 200000}, "[03] 2.2"},
		{"ai.rate_limits.per_ip", cfg.AI.RateLimits.PerIP, Bucket{Rate: 30, Burst: 10}, "[03] 2.2"},
		{"ai.rate_limits.test", cfg.AI.RateLimits.Test, Bucket{Rate: 5, Burst: 2}, "[03] 2.2 (= [04] test bucket 5/min)"},
		{"ai.capabilities.chat.enabled", cfg.AI.Capabilities.Chat.Enabled, true, "[03] 2.2"},
		{"ai.capabilities.chat.allow_broadcast", cfg.AI.Capabilities.Chat.AllowBroadcast, true, "[03] 2.2"},
		{"ai.capabilities.chat.room_context", cfg.AI.Capabilities.Chat.RoomContext, "ai_thread", "[03] 2.2, 5.1"},
		{"ai.capabilities.chat.max_excerpt_messages", cfg.AI.Capabilities.Chat.MaxExcerptMessages, 20, "[05] R11 (max 20)"},
		{"ai.capabilities.translate.enabled", cfg.AI.Capabilities.Translate.Enabled, false, "[03] 2.2"},
		{"ai.capabilities.translate.max_chars", cfg.AI.Capabilities.Translate.MaxChars, 1000, "[03] 2.2 (MiroTalk CHAT_TRANSLATION_MAX_CHARS)"},
		{"ai.capabilities.translate.max_tokens", cfg.AI.Capabilities.Translate.MaxTokens, 1000, "[03] 2.2"},
		{"ai.capabilities.translate.reasoning_effort", cfg.AI.Capabilities.Translate.ReasoningEffort, "none", "[03] 2.2"},
		{"ai.capabilities.translate.rate_per_minute", cfg.AI.Capabilities.Translate.RatePerMinute, 20, "[03] 2.2"},
		{"ai.capabilities.transcribe.enabled", cfg.AI.Capabilities.Transcribe.Enabled, false, "[03] 2.2"},
		{"ai.capabilities.transcribe.model", cfg.AI.Capabilities.Transcribe.Model, "whisper-1", "[03] 2.2"},
		{"ai.capabilities.transcribe.segment_seconds", cfg.AI.Capabilities.Transcribe.SegmentSeconds, 3, "[03] 2.2"},
		{"ai.capabilities.transcribe.max_audio_bytes", cfg.AI.Capabilities.Transcribe.MaxAudioBytes, int64(26214400), "[03] 2.2 (25 MiB)"},
		{"ai.capabilities.transcribe.timeout_seconds", cfg.AI.Capabilities.Transcribe.TimeoutSeconds, 30, "[03] 2.2"},
		{"ai.capabilities.transcribe.rate_per_minute", cfg.AI.Capabilities.Transcribe.RatePerMinute, 40, "[03] 2.2"},
		{"ai.capabilities.transcribe.response_format", cfg.AI.Capabilities.Transcribe.ResponseFormat, "verbose_json", "[03] 2.2"},
		{"ai.capabilities.transcribe.hallucination_filter", cfg.AI.Capabilities.Transcribe.HallucinationFilter, HallucinationFilter{Enabled: true, Phrases: []string{}, NoSpeechProbThreshold: 0.6, AvgLogprobThreshold: -0.4}, "[03] 2.2"},
		{"ai.capabilities.summarize.enabled", cfg.AI.Capabilities.Summarize.Enabled, true, "[03] 2.2"},
		{"ai.capabilities.summarize.max_input_chars", cfg.AI.Capabilities.Summarize.MaxInputChars, 120000, "[03] 2.2"},
		{"ai.capabilities.summarize.max_chunks", cfg.AI.Capabilities.Summarize.MaxChunks, 4, "[03] 2.2"},
		{"ai.capabilities.summarize.max_tokens", cfg.AI.Capabilities.Summarize.MaxTokens, 2000, "[03] 2.2"},
		{"ai.capabilities.summarize.presenter_only", cfg.AI.Capabilities.Summarize.PresenterOnly, true, "[03] 2.2"},
		{"ai.capabilities.summarize.rate_per_10_minutes", cfg.AI.Capabilities.Summarize.RatePer10Minutes, 3, "[03] 2.2"},
		{"ai.providers", len(cfg.AI.Providers), 0, "no provider unless configured"},
	}
	for _, tc := range cases {
		t.Run(tc.key, func(t *testing.T) {
			if !reflect.DeepEqual(tc.got, tc.want) {
				t.Errorf("default %s = %#v, want %#v (%s)", tc.key, tc.got, tc.want, tc.src)
			}
		})
	}
	// Where the specification is silent the default is the conservative one: off, empty, no third party.
	for name, off := range map[string]bool{
		"room.lobby_default":               cfg.Room.LobbyDefault,
		"room.single_session_per_identity": cfg.Room.SingleSessionPerIdentity,
		"access.host_protected":            cfg.Access.HostProtected, "access.user_auth": cfg.Access.UserAuth,
		"turn.force_relay": cfg.TURN.ForceRelay, "turn.icetest_public": cfg.TURN.IceTestPublic,
		"gif.enabled": cfg.GIF.Enabled, "geoip.enabled": cfg.GeoIP.Enabled, "api.show_active_rooms": cfg.API.ShowActiveRooms,
		"observability.metrics.enabled": cfg.Observability.Metrics.Enabled, "ai.enabled": cfg.AI.Enabled,
		"notify.email.enabled": cfg.Notify.Email.Enabled, "integrations.slack.enabled": cfg.Integrations.Slack.Enabled,
		"integrations.mattermost.enabled": cfg.Integrations.Mattermost.Enabled, "stats.enabled": cfg.Stats.Enabled,
		"tunnel.enabled": cfg.Tunnel.Enabled, "survey.enabled": cfg.Survey.Enabled, "redirect.enabled": cfg.Redirect.Enabled,
	} {
		if off {
			t.Errorf("%s defaults to on; the specification gives no default so it must be off", name)
		}
	}
	if cfg.GeoIP.URLTemplate != "" || len(cfg.TURN.TURNURLs) != 0 || len(cfg.HTTP.CORS.Origins) != 0 || len(cfg.Signaling.AllowedOrigins) != 0 {
		t.Error("a list or URL that would contact or admit a third party defaults to non-empty")
	}
}

func TestLoadAliasUnderNullSectionIsNotLost(t *testing.T) {
	// `access:` present but empty (null): the alias value must move into it, never vanish
	// (host_protected dropped silently would fail open).
	cases := map[string]string{
		"null access":       "auth:\n  host_protected: true\n  host_users: \"alice:0e3f9a1c77d4\"\naccess:\n",
		"explicit null":     "auth:\n  host_protected: true\n  host_users: \"alice:0e3f9a1c77d4\"\naccess: null\n",
		"tilde":             "auth:\n  host_protected: true\n  host_users: \"alice:0e3f9a1c77d4\"\naccess: ~\n",
		"absent access":     "auth:\n  host_protected: true\n  host_users: \"alice:0e3f9a1c77d4\"\n",
		"flow empty access": "auth:\n  host_protected: true\n  host_users: \"alice:0e3f9a1c77d4\"\naccess: {}\n",
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			cfg, _ := mustLoad(t, writeFile(t, "c.yaml", body), secretEnv(t))
			if !cfg.Access.HostProtected {
				t.Fatal("auth.host_protected was dropped: host protection failed open")
			}
		})
	}
	t.Run("user_auth under null access", func(t *testing.T) {
		cfg, _ := mustLoad(t, writeFile(t, "c.yaml", "auth:\n  user_auth: true\n  host_users: \"a:0e3f9a1c77d4\"\naccess:\n"), secretEnv(t))
		if !cfg.Access.UserAuth {
			t.Fatal("auth.user_auth dropped")
		}
	})
	t.Run("room alias under null room", func(t *testing.T) {
		// room.presenter_reelection moves within room; a null `room:` has no alias to move.
		cfg, _ := mustLoad(t, writeFile(t, "c.yaml", "room:\n"), secretEnv(t))
		if !cfg.Room.HostReelection {
			t.Fatal("defaults lost")
		}
	})
	t.Run("destination of another type is an error", func(t *testing.T) {
		_, _, err := Load(writeFile(t, "c.yaml", "auth:\n  host_protected: true\naccess: [open]\n"), []string{secretEnv(t)})
		if err == nil || !strings.Contains(err.Error(), "auth.host_protected") {
			t.Fatalf("the alias must not vanish silently when access is not a mapping: %v", err)
		}
	})
	t.Run("string destination is an error", func(t *testing.T) {
		_, _, err := Load(writeFile(t, "c.yaml", "auth:\n  user_auth: true\naccess: nope\n"), []string{secretEnv(t)})
		if err == nil || !strings.Contains(err.Error(), "auth.user_auth") {
			t.Fatalf("%v", err)
		}
	})
}

func TestLoadMergeKeyIsRefused(t *testing.T) {
	cases := map[string]string{
		"struct":     "room:\n  <<: {max_participants: 4}\n",
		"anchor":     "room: &r\n  max_participants: 4\nsignaling:\n  <<: *r\n",
		"open map":   "brand:\n  og:\n    <<: {title: x}\n",
		"top level":  "<<: {room: {max_participants: 4}}\n",
		"hides keys": "room:\n  <<: {lobby_default: true, bogus_key: 1}\n",
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			_, _, err := Load(writeFile(t, "c.yaml", body), []string{secretEnv(t)})
			if err == nil || !strings.Contains(err.Error(), "merge keys are not supported") {
				t.Fatalf("merge key accepted: %v", err)
			}
		})
	}
	// Aliases of whole values stay legal.
	body := "survey: &s {enabled: true, url: \"https://s.example.com\"}\nredirect: *s\n"
	cfg, _ := mustLoad(t, writeFile(t, "c.yaml", body), secretEnv(t))
	if cfg.Redirect.URL != "https://s.example.com" {
		t.Fatalf("plain alias broken: %+v", cfg.Redirect)
	}
}

func TestLoadReportsAllErrorsInOnePass(t *testing.T) {
	// An unknown key, a type error, an interpolation error, a bad env value, a bad
	// legacy value and a validation error: every one is listed, not only the first.
	body := "server:\n  lisen: x\nroom:\n  max_participants: lots\nbrand:\n  app:\n    name: ${BAD x\nlog:\n  level: loud\n"
	_, _, err := Load(writeFile(t, "c.yaml", body), []string{
		secretEnv(t), "AEDES_ROOM_IDLE_TTL=soon", "ROOM_BAN_ENABLED=maybe", "AEDES_SIGNALING_PING_INTERVAL=0",
	})
	var ce *Error
	if !errors.As(err, &ce) {
		t.Fatalf("got %v", err)
	}
	for _, want := range []string{"server.lisen: unknown key", "room.max_participants", "brand.app.name", "AEDES_ROOM_IDLE_TTL", "ROOM_BAN_ENABLED", "log.level", "signaling.ping_interval"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("missing %q in:\n%v", want, err)
		}
	}
	if len(ce.Errs) < 7 {
		t.Errorf("only %d errors reported", len(ce.Errs))
	}
}

func TestLoadInterpolationErrorsDoNotEchoTheExpression(t *testing.T) {
	const marker = "S3CR3TMARKERzz9q"
	for name, val := range map[string]string{
		"invalid name":  "${" + marker + " x}",
		"unterminated":  "${" + marker,
		"digit first":   "${1" + marker + "}",
		"nested dollar": "${" + marker + "${INNER}}",
	} {
		t.Run(name, func(t *testing.T) {
			p := writeFile(t, "c.yaml", "brand:\n  app:\n    name: \""+val+"\"\n")
			_, _, err := Load(p, []string{secretEnv(t)})
			if err == nil {
				t.Fatal("accepted")
			}
			if strings.Contains(err.Error(), marker) {
				t.Fatalf("the error repeats part of the value: %v", err)
			}
			if !strings.Contains(err.Error(), "brand.app.name") || !strings.Contains(err.Error(), "$${") {
				t.Fatalf("the error must name the key and the escape: %v", err)
			}
		})
	}
}

func TestLoadMergeKeyInNestedOpenMapIsRefused(t *testing.T) {
	body := "themes:\n  presets:\n    ocean:\n      <<: {\"--accent-primary\": \"#1d6fa5\"}\n"
	_, _, err := Load(writeFile(t, "c.yaml", body), []string{secretEnv(t)})
	if err == nil || !strings.Contains(err.Error(), "themes.presets.ocean.<<") {
		t.Fatalf("merge key in a nested open section accepted: %v", err)
	}
}
