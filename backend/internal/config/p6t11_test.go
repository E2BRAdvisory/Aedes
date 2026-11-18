package config

import (
	"strings"
	"testing"
)

const p6t11UUID = "7d9c2a40-1f7e-4c55-9a51-0d2f4b6e8a13"

// P6-T11: defaults. server.maintenance is off ([05] P6-T11: the page is opt-in); the Sentry
// environment tag defaults to "production".
func TestP6T11Defaults(t *testing.T) {
	d := Default()
	if d.Server.Maintenance {
		t.Error("server.maintenance must default to false")
	}
	if d.Observability.Sentry.Environment != "production" {
		t.Errorf("observability.sentry.environment = %q", d.Observability.Sentry.Environment)
	}
	if d.Stats.Enabled || d.Tunnel.Enabled || d.Observability.Sentry.Enabled {
		t.Error("stats, tunnel and sentry are off by default (no third party contacted)")
	}
	if err := Validate(validConfig(t)); err != nil {
		t.Fatalf("defaults must validate: %v", err)
	}
}

func TestP6T11ValidateRules(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*Config)
		want   string // "" = valid
	}{
		{"stats ok", func(c *Config) {
			c.Stats = StatsConfig{Enabled: true, Src: "https://umami.example.com/script.js", WebsiteID: p6t11UUID}
		}, ""},
		{"stats website id not a uuid", func(c *Config) {
			c.Stats = StatsConfig{Enabled: true, Src: "https://umami.example.com/script.js", WebsiteID: "abc"}
		}, "stats.website_id"},
		{"stats src wildcard host", func(c *Config) {
			c.Stats = StatsConfig{Enabled: true, Src: "https://*.example.com/script.js", WebsiteID: p6t11UUID}
		}, "stats.src"},
		{"stats src credentials", func(c *Config) {
			c.Stats = StatsConfig{Enabled: true, Src: "https://u:p@umami.example.com/s.js", WebsiteID: p6t11UUID}
		}, "stats.src"},
		{"stats src javascript scheme", func(c *Config) {
			c.Stats = StatsConfig{Enabled: true, Src: "javascript:alert(1)", WebsiteID: p6t11UUID}
		}, "stats.src"},
		{"stats disabled ignores garbage", func(c *Config) { c.Stats = StatsConfig{Src: "x", WebsiteID: "y"} }, ""},
		{"sentry ok", func(c *Config) {
			c.Observability.Sentry = SentryConfig{Enabled: true, DSN: "https://abc123@o1.ingest.example.com/42", Environment: "staging"}
		}, ""},
		{"sentry dsn no key", func(c *Config) {
			c.Observability.Sentry = SentryConfig{Enabled: true, DSN: "https://o1.ingest.example.com/42"}
		}, "observability.sentry.dsn"},
		{"sentry dsn no project id", func(c *Config) {
			c.Observability.Sentry = SentryConfig{Enabled: true, DSN: "https://abc123@o1.ingest.example.com/project"}
		}, "observability.sentry.dsn"},
		{"sentry environment bad", func(c *Config) {
			c.Observability.Sentry = SentryConfig{Enabled: true, DSN: "https://abc123@o1.example.com/1", Environment: "prod env"}
		}, "observability.sentry.environment"},
		{"tunnel needs token", func(c *Config) { c.Tunnel.Enabled = true }, "tunnel.authtoken"},
		{"tunnel ok", func(c *Config) { c.Tunnel = TunnelConfig{Enabled: true, AuthToken: "2abcDEF_ghi"} }, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := validConfig(t)
			tc.mutate(c)
			err := Validate(c)
			switch {
			case tc.want == "" && err != nil:
				t.Fatalf("refused: %v", err)
			case tc.want != "" && (err == nil || !strings.Contains(err.Error(), tc.want)):
				t.Fatalf("got %v, want an error mentioning %q", err, tc.want)
			}
		})
	}
}

// A refused DSN never appears in the error text: it carries the project key.
func TestP6T11InvalidDSNIsNotEchoed(t *testing.T) {
	c := validConfig(t)
	c.Observability.Sentry = SentryConfig{Enabled: true, DSN: "ftp://SUPERSECRETKEY@o1.example.com/notanumber"}
	err := Validate(c)
	if err == nil || strings.Contains(err.Error(), "SUPERSECRETKEY") {
		t.Fatalf("error = %v", err)
	}
}

func TestP6T11EnvAndYAML(t *testing.T) {
	path := writeFile(t, "c.yaml", "server:\n  maintenance: true\nobservability:\n  sentry:\n    environment: staging\n")
	cfg, _ := mustLoad(t, path, secretEnv(t))
	if !cfg.Server.Maintenance || cfg.Observability.Sentry.Environment != "staging" {
		t.Fatalf("yaml not read: %+v %+v", cfg.Server, cfg.Observability.Sentry)
	}
	cfg, _ = mustLoad(t, writeFile(t, "e.yaml", ""), secretEnv(t), "AEDES_SERVER_MAINTENANCE=true")
	if !cfg.Server.Maintenance {
		t.Fatal("AEDES_SERVER_MAINTENANCE not read")
	}
}

func TestP6T11StatsAnalytics(t *testing.T) {
	cases := []struct {
		name   string
		s      StatsConfig
		origin string
	}{
		{"off", StatsConfig{Src: "https://u.example.com/s.js", WebsiteID: p6t11UUID}, ""},
		{"on", StatsConfig{Enabled: true, Src: "https://U.Example.com/script.js", WebsiteID: p6t11UUID}, "https://u.example.com"},
		{"port", StatsConfig{Enabled: true, Src: "http://localhost:3001/script.js", WebsiteID: p6t11UUID}, "http://localhost:3001"},
		{"bad id", StatsConfig{Enabled: true, Src: "https://u.example.com/s.js", WebsiteID: "x"}, ""},
		{"credentials", StatsConfig{Enabled: true, Src: "https://a:b@u.example.com/s.js", WebsiteID: p6t11UUID}, ""},
		{"wildcard", StatsConfig{Enabled: true, Src: "https://*/s.js", WebsiteID: p6t11UUID}, ""},
		{"scheme", StatsConfig{Enabled: true, Src: "data:text/javascript,1", WebsiteID: p6t11UUID}, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.s.AnalyticsOrigin(); got != tc.origin {
				t.Errorf("origin = %q, want %q", got, tc.origin)
			}
			if _, _, ok := tc.s.Analytics(); ok != (tc.origin != "") {
				t.Errorf("ok = %v", ok)
			}
		})
	}
}
