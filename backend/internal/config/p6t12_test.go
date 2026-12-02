package config

import (
	"strings"
	"testing"
)

const (
	p6t12ServerDSN  = "https://SERVERKEY1234@o1.ingest.example.com/10"
	p6t12BrowserDSN = "https://browserkey5678@o1.ingest.example.com/20"
)

// P6-T12: the browser DSN is off by default and independent of the server reporter.
func TestP6T12BrowserDSNDefaultsOff(t *testing.T) {
	d := Default()
	if d.Observability.Sentry.BrowserDSN != "" {
		t.Fatalf("observability.sentry.browser_dsn default = %q, want empty (no third party contacted)", d.Observability.Sentry.BrowserDSN)
	}
	if _, _, ok := d.Observability.Sentry.BrowserReport(); ok {
		t.Fatal("BrowserReport on the defaults")
	}
	if got := d.Observability.Sentry.BrowserOrigin(); got != "" {
		t.Fatalf("BrowserOrigin on the defaults = %q", got)
	}
}

func TestP6T12BrowserDSNValidation(t *testing.T) {
	cases := []struct {
		name string
		sent SentryConfig
		want string // "" = valid
	}{
		{"empty is off", SentryConfig{}, ""},
		{"ok", SentryConfig{BrowserDSN: p6t12BrowserDSN}, ""},
		{"ok with port and path prefix", SentryConfig{BrowserDSN: "https://k1@sentry.example.com:8443/errors/ingest/7"}, ""},
		{"ok without the server reporter", SentryConfig{Enabled: false, DSN: p6t12ServerDSN, BrowserDSN: p6t12BrowserDSN}, ""},
		{"http refused", SentryConfig{BrowserDSN: "http://k1@sentry.example.com/1"}, "observability.sentry.browser_dsn"},
		{"no public key", SentryConfig{BrowserDSN: "https://sentry.example.com/1"}, "observability.sentry.browser_dsn"},
		{"secret key refused", SentryConfig{BrowserDSN: "https://k1:s3cr3t@sentry.example.com/1"}, "secret key"},
		{"no project id", SentryConfig{BrowserDSN: "https://k1@sentry.example.com/project"}, "project id"},
		{"no path", SentryConfig{BrowserDSN: "https://k1@sentry.example.com"}, "project id"},
		{"query refused", SentryConfig{BrowserDSN: "https://k1@sentry.example.com/1?x=y"}, "query or fragment"},
		{"fragment refused", SentryConfig{BrowserDSN: "https://k1@sentry.example.com/1#x"}, "query or fragment"},
		{"wildcard host", SentryConfig{BrowserDSN: "https://k1@*.example.com/1"}, "observability.sentry.browser_dsn"},
		{"dot-dot segment", SentryConfig{BrowserDSN: "https://k1@sentry.example.com/../1"}, "path segment"},
		{"javascript scheme", SentryConfig{BrowserDSN: "javascript:alert(1)"}, "observability.sentry.browser_dsn"},
		{"space", SentryConfig{BrowserDSN: "https://k1@sentry.example.com/1 "}, "observability.sentry.browser_dsn"},
		{"too long", SentryConfig{BrowserDSN: "https://k1@sentry.example.com/" + strings.Repeat("a/", 1100) + "1"}, "observability.sentry.browser_dsn"},
		{"same as the server DSN", SentryConfig{Enabled: true, DSN: p6t12ServerDSN, BrowserDSN: p6t12ServerDSN}, "observability.sentry.dsn"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := validConfig(t)
			c.Observability.Sentry = tc.sent
			err := Validate(c)
			switch {
			case tc.want == "" && err != nil:
				t.Fatalf("refused: %v", err)
			case tc.want != "" && (err == nil || !strings.Contains(err.Error(), tc.want)):
				t.Fatalf("got %v, want an error mentioning %q", err, tc.want)
			}
			if err != nil {
				for _, leak := range []string{"SERVERKEY1234", "s3cr3t", "browserkey5678"} {
					if strings.Contains(err.Error(), leak) {
						t.Fatalf("error text echoes the DSN: %v", err)
					}
				}
			}
		})
	}
}

// BrowserReport never exposes the server DSN, and hand-built configs are checked again.
func TestP6T12BrowserReport(t *testing.T) {
	cases := []struct {
		name       string
		sent       SentryConfig
		dsn, env   string
		origin     string
		wantExpose bool
	}{
		{"off", SentryConfig{Enabled: true, DSN: p6t12ServerDSN}, "", "", "", false},
		{"on", SentryConfig{BrowserDSN: p6t12BrowserDSN, Environment: "staging"}, p6t12BrowserDSN, "staging", "https://o1.ingest.example.com", true},
		{"server reporter on too", SentryConfig{Enabled: true, DSN: p6t12ServerDSN, BrowserDSN: p6t12BrowserDSN, Environment: "production"}, p6t12BrowserDSN, "production", "https://o1.ingest.example.com", true},
		{"host is lower-cased, port kept", SentryConfig{BrowserDSN: "https://k1@Sentry.Example.COM:8443/3"}, "https://k1@Sentry.Example.COM:8443/3", "", "https://sentry.example.com:8443", true},
		{"bad environment tag is dropped, not served", SentryConfig{BrowserDSN: p6t12BrowserDSN, Environment: "prod env"}, p6t12BrowserDSN, "", "https://o1.ingest.example.com", true},
		{"invalid DSN built by hand", SentryConfig{BrowserDSN: "http://k1@sentry.example.com/1"}, "", "", "", false},
		{"secret key built by hand", SentryConfig{BrowserDSN: "https://k1:zz@sentry.example.com/1"}, "", "", "", false},
		{"server DSN pasted by hand", SentryConfig{DSN: p6t12ServerDSN, BrowserDSN: p6t12ServerDSN}, "", "", "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dsn, env, ok := tc.sent.BrowserReport()
			if ok != tc.wantExpose || dsn != tc.dsn || env != tc.env {
				t.Fatalf("BrowserReport = (%q, %q, %v), want (%q, %q, %v)", dsn, env, ok, tc.dsn, tc.env, tc.wantExpose)
			}
			if strings.Contains(dsn, "SERVERKEY1234") {
				t.Fatal("the server DSN was exposed")
			}
			if got := tc.sent.BrowserOrigin(); got != tc.origin {
				t.Fatalf("BrowserOrigin = %q, want %q", got, tc.origin)
			}
		})
	}
}

// YAML, the canonical environment variable and the legacy MiroTalk-style SENTRY_ prefix all reach the field.
func TestP6T12BrowserDSNSources(t *testing.T) {
	cfg, _ := mustLoad(t, writeFile(t, "c.yaml", "observability:\n  sentry:\n    browser_dsn: "+p6t12BrowserDSN+"\n"), secretEnv(t))
	if cfg.Observability.Sentry.BrowserDSN != p6t12BrowserDSN {
		t.Fatalf("yaml not read: %q", cfg.Observability.Sentry.BrowserDSN)
	}
	cfg, _ = mustLoad(t, writeFile(t, "e.yaml", ""), secretEnv(t), "AEDES_OBSERVABILITY_SENTRY_BROWSER_DSN="+p6t12BrowserDSN)
	if cfg.Observability.Sentry.BrowserDSN != p6t12BrowserDSN {
		t.Fatalf("AEDES_OBSERVABILITY_SENTRY_BROWSER_DSN not read: %q", cfg.Observability.Sentry.BrowserDSN)
	}
	cfg, _ = mustLoad(t, writeFile(t, "l.yaml", ""), secretEnv(t), "AEDES_COMPAT_MIROTALK_ENV=true", "SENTRY_BROWSER_DSN="+p6t12BrowserDSN)
	if cfg.Observability.Sentry.BrowserDSN != p6t12BrowserDSN {
		t.Fatalf("SENTRY_BROWSER_DSN not read: %q", cfg.Observability.Sentry.BrowserDSN)
	}
}
