package middleware

import (
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// w14bFeature returns the allowlist of one Permissions-Policy feature ("" when the feature is absent).
func w14bFeature(pp, name string) string {
	for _, p := range strings.Split(pp, ", ") {
		if strings.HasPrefix(p, name+"=") {
			return strings.TrimPrefix(p, name+"=")
		}
	}
	return ""
}

// The shared player frames a third party: the Permissions-Policy has to let that frame use fullscreen
// or the iframe allow= attribute is void. The origins are the ones frame-src lets in. Autoplay is NOT widened: the player iframe does not ask for it.
func TestPermissionsPolicyCoversFrameSrc(t *testing.T) {
	const yt = `"https://www.youtube-nocookie.com"`
	cases := []struct {
		name  string
		cfg   SecurityHeadersConfig
		want  map[string]string // feature -> allowlist
		frame string            // expected frame-src directive
	}{
		{
			name: "default: the built-in player origin",
			cfg:  SecurityHeadersConfig{},
			want: map[string]string{
				"fullscreen": "(self " + yt + ")", "autoplay": "(self)",
				"camera": "(self)", "microphone": "(self)", "display-capture": "(self)", "clipboard-write": "(self)", "geolocation": "(self)",
			},
			frame: "frame-src https://www.youtube-nocookie.com",
		},
		{
			name: "extra frame-src origins, embed origins and duplicates",
			cfg: SecurityHeadersConfig{
				EmbedOrigins: []string{"https://host.example"},
				CSP: config.CSPConfig{ExtraFrameSrc: []string{
					"https://player.vimeo.com", "HTTPS://Host.Example:443", "https://cdn.example:8443/embed/", "https://*.media.example",
					"https://www.youtube-nocookie.com",
				}},
			},
			want: map[string]string{
				"fullscreen": "(self \"https://host.example\" " + yt + " \"https://player.vimeo.com\" \"https://cdn.example:8443\" \"https://*.media.example\")",
				"autoplay":   "(self \"https://host.example\")",
				// the device and clipboard features never reach a framed third party
				"camera": "(self \"https://host.example\")", "microphone": "(self \"https://host.example\")",
				"display-capture": "(self \"https://host.example\")", "clipboard-write": "(self \"https://host.example\")", "geolocation": "(self)",
			},
			frame: "frame-src https://www.youtube-nocookie.com https://player.vimeo.com HTTPS://Host.Example:443 https://cdn.example:8443/embed/ https://*.media.example",
		},
		{
			name: "sources with no origin form are left out",
			cfg: SecurityHeadersConfig{CSP: config.CSPConfig{ExtraFrameSrc: []string{
				"'self'", "https:", "*", "https://host.example:*", "https://a*.example", "data:",
			}}},
			want:  map[string]string{"fullscreen": "(self " + yt + ")", "autoplay": "(self)"},
			frame: "frame-src https://www.youtube-nocookie.com 'self' https: * https://host.example:* https://a*.example data:",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			mw, err := SecurityHeaders(c.cfg)
			rec := t05Do(t05Must(t, mw, err)(t05OK()), "GET", "/", nil)
			pp := rec.Header().Get("Permissions-Policy")
			for feat, want := range c.want {
				if got := w14bFeature(pp, feat); got != want {
					t.Errorf("%s = %q, want %q (header %q)", feat, got, want, pp)
				}
			}
			if got := t05Directive(rec.Header().Get("Content-Security-Policy"), "frame-src"); got != c.frame {
				t.Errorf("frame-src = %q, want %q", got, c.frame)
			}
		})
	}
}

func TestPermissionsOrigin(t *testing.T) {
	cases := []struct {
		in   string
		want string
		ok   bool
	}{
		{"https://www.youtube-nocookie.com", "https://www.youtube-nocookie.com", true},
		{"HTTPS://Player.Example:443/x?y=1", "https://player.example", true},
		{"http://localhost:8080", "http://localhost:8080", true},
		{"https://*.example.com", "https://*.example.com", true},
		{"https://[::1]:9000", "https://[::1]:9000", true},
		{"https://user@host.example", "", false},
		{"https://host.example:*", "", false},
		{"https://*", "", false},
		{"https://a.*.example", "", false},
		{"https:", "", false}, {"*", "", false}, {"'self'", "", false}, {"data:", "", false}, {"wss://host.example", "", false},
		{"", "", false},
	}
	for _, c := range cases {
		got, ok := permissionsOrigin(c.in)
		if got != c.want || ok != c.ok {
			t.Errorf("permissionsOrigin(%q) = %q, %v; want %q, %v", c.in, got, ok, c.want, c.ok)
		}
	}
}
