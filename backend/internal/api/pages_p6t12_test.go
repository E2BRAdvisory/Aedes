package api

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

const (
	p6t12ServerDSN  = "https://SERVERKEY1234:SERVERSECRET99@o1.ingest.example.com/10"
	p6t12BrowserDSN = "https://browserkey5678@o1.ingest.example.com/20"
)

// P6-T12: GET /stats also carries the browser error reporter, from observability.sentry.browser_dsn only.
func TestP6T12StatsSentry(t *testing.T) {
	tests := []struct {
		name string
		mut  func(*config.Config)
		want string
	}{
		{"nothing configured", func(c *config.Config) {}, `{"enabled":false}`},
		{"server DSN alone is never served", func(c *config.Config) {
			c.Observability.Sentry = config.SentryConfig{Enabled: true, DSN: p6t12ServerDSN, Environment: "production"}
		}, `{"enabled":false}`},
		{"browser DSN", func(c *config.Config) {
			c.Observability.Sentry = config.SentryConfig{BrowserDSN: p6t12BrowserDSN, Environment: "staging"}
		}, `{"enabled":false,"sentry":{"dsn":"` + p6t12BrowserDSN + `","environment":"staging"}}`},
		{"both DSNs: only the browser one", func(c *config.Config) {
			c.Observability.Sentry = config.SentryConfig{Enabled: true, DSN: p6t12ServerDSN, BrowserDSN: p6t12BrowserDSN, Environment: "production"}
		}, `{"enabled":false,"sentry":{"dsn":"` + p6t12BrowserDSN + `","environment":"production"}}`},
		{"umami and sentry are independent", func(c *config.Config) {
			c.Stats = config.StatsConfig{Enabled: true, Src: "https://u.example/s.js", WebsiteID: p6t11StatsID}
			c.Observability.Sentry = config.SentryConfig{BrowserDSN: p6t12BrowserDSN}
		}, `{"enabled":true,"src":"https://u.example/s.js","id":"` + p6t11StatsID + `","sentry":{"dsn":"` + p6t12BrowserDSN + `"}}`},
		{"a DSN with a secret key is not served", func(c *config.Config) {
			c.Observability.Sentry = config.SentryConfig{BrowserDSN: p6t12ServerDSN}
		}, `{"enabled":false}`},
		{"http DSN is not served", func(c *config.Config) {
			c.Observability.Sentry = config.SentryConfig{BrowserDSN: "http://k@o1.ingest.example.com/1"}
		}, `{"enabled":false}`},
		{"the server DSN pasted as browser DSN is not served", func(c *config.Config) {
			c.Observability.Sentry = config.SentryConfig{DSN: "https://k@o1.ingest.example.com/1", BrowserDSN: "https://k@o1.ingest.example.com/1"}
		}, `{"enabled":false}`},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e := t18New(t, tc.mut)
			body := strings.TrimSpace(e.do("GET", "/stats", "").Body.String())
			if body != tc.want {
				t.Fatalf("got %s, want %s", body, tc.want)
			}
			if !json.Valid([]byte(body)) {
				t.Fatalf("not JSON: %s", body)
			}
			for _, leak := range []string{"SERVERKEY1234", "SERVERSECRET99"} {
				if strings.Contains(body, leak) {
					t.Fatalf("the server DSN reached the response: %s", body)
				}
			}
		})
	}
}
