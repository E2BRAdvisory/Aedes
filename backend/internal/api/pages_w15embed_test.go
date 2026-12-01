package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// themes.default alone (no presets, no custom tokens) must reach the browser.
func TestW15ThemesDefaultWithoutPresets(t *testing.T) {
	tests := []struct {
		name    string
		def     string
		presets map[string]config.StringMap
		custom  config.StringMap
		want    string // "" = message false
	}{
		{"light alone", "light", nil, nil, "light"},
		{"dark alone", "dark", nil, nil, "dark"},
		{"preset name without that preset", "dune", nil, nil, "dune"},
		{"nothing configured", "", nil, nil, ""},
		{"unusable default name", "bad name; x", nil, nil, ""},
		{"unusable default but a preset", "bad name; x", map[string]config.StringMap{"dune": {"--bg": "#111"}}, nil, ""},
		{"default and custom", "light", nil, config.StringMap{"--accent-warn": "#c9a227"}, "light"},
		{"default and preset", "dune", map[string]config.StringMap{"dune": {"--bg": "#111"}}, nil, "dune"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			e := t18New(t, func(c *config.Config) {
				c.Themes.Default, c.Themes.Presets, c.Themes.Custom = tc.def, tc.presets, tc.custom
			})
			w := e.do("GET", "/themes", "")
			if w.Code != 200 {
				t.Fatalf("status %d", w.Code)
			}
			if tc.want == "" && tc.presets == nil && tc.custom == nil {
				if !strings.Contains(w.Body.String(), `"message":false`) {
					t.Fatalf("want false: %s", w.Body.String())
				}
				return
			}
			var m struct {
				Message themesView `json:"message"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
				t.Fatalf("not a themes document: %v: %s", err, w.Body.String())
			}
			if m.Message.Default != tc.want {
				t.Fatalf("default %q, want %q: %s", m.Message.Default, tc.want, w.Body.String())
			}
			// the document keeps its shape: objects, never null
			if !strings.Contains(w.Body.String(), `"presets":{`) || !strings.Contains(w.Body.String(), `"custom":{`) {
				t.Fatalf("presets/custom must be objects: %s", w.Body.String())
			}
		})
	}
}

// fakeNormalize stands in for middleware.NormalizeOrigins (api cannot import it): lowercase, no trailing
// slash, http(s) only, error otherwise.
func w15FakeNormalize(in []string) ([]string, error) {
	out := make([]string, 0, len(in))
	for _, o := range in {
		l := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(o)), "/")
		if !strings.HasPrefix(l, "https://") && !strings.HasPrefix(l, "http://") {
			return nil, errors.New("not a web origin")
		}
		out = append(out, l)
	}
	return out, nil
}

func TestW15BrandEmbedOrigins(t *testing.T) {
	get := func(t *testing.T, norm func([]string) ([]string, error), origins []string) []string {
		t.Helper()
		cfg := config.Default()
		cfg.HTTP.Embed.Origins = origins
		rt := NewRouter(Options{Guard: NewGuard(config.APIConfig{}, nil)})
		if err := RegisterPageHelpers(rt, PageHelpersOptions{
			HasAsset: func(string) bool { return false }, Shell: http.NotFoundHandler(), NormalizeOrigins: norm,
			ActiveMiddleware: []Middleware{func(h http.Handler) http.Handler { return h }},
			Config:           func() *config.Config { return cfg },
		}); err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		rt.Handler().ServeHTTP(w, httptest.NewRequest("GET", "/brand", nil))
		var m struct {
			Message struct {
				EmbedOrigins []string `json:"embedOrigins"`
			} `json:"message"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(w.Body.String(), `"embedOrigins":[`) {
			t.Fatalf("embedOrigins must be an array: %s", w.Body.String())
		}
		return m.Message.EmbedOrigins
	}
	if got := get(t, w15FakeNormalize, nil); len(got) != 0 {
		t.Fatalf("none configured: %v", got)
	}
	got := get(t, w15FakeNormalize, []string{"https://Site.example/", "https://site.example", "http://localhost:8080", "ftp://x.example", "https://[::1]:9000"})
	want := []string{"https://site.example", "http://localhost:8080", "https://[::1]:9000"} // duplicates and the entry in error are dropped
	if !slices.Equal(got, want) {
		t.Fatalf("embedOrigins %v, want %v", got, want)
	}
	if got := get(t, nil, []string{"https://site.example"}); len(got) != 0 {
		t.Fatalf("without a normaliser embedOrigins must be empty: %v", got)
	}
}
