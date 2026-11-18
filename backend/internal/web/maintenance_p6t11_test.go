package web

import (
	"os"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// P6-T11: with Options.Maintenance on, every route of the app answers 503 with the static page.
func TestP6T11MaintenancePage(t *testing.T) {
	h := New(Options{FS: os.DirFS("testdata/dist"), Maintenance: func() bool { return true }})
	for _, tc := range []struct{ method, path string }{
		{"GET", "/"}, {"GET", "/newcall"}, {"GET", "/join/demo-room"}, {"GET", "/join"}, {"GET", "/login"},
		{"GET", "/some-room"}, {"GET", "/assets/app.js"}, {"GET", "/robots.txt"}, {"HEAD", "/"}, {"POST", "/"},
	} {
		r := t07Do(t, h, tc.method, tc.path, nil)
		if r.StatusCode != 503 {
			t.Errorf("%s %s: %d, want 503", tc.method, tc.path, r.StatusCode)
			continue
		}
		if got := r.Header.Get("Retry-After"); got != "120" {
			t.Errorf("%s %s: Retry-After %q", tc.method, tc.path, got)
		}
		if got := r.Header.Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s %s: Cache-Control %q", tc.method, tc.path, got)
		}
		if got := r.Header.Get("Content-Type"); got != "text/html; charset=utf-8" {
			t.Errorf("%s %s: Content-Type %q", tc.method, tc.path, got)
		}
		if tc.method == "HEAD" {
			if r.body != "" {
				t.Errorf("HEAD carried a body")
			}
			continue
		}
		low := strings.ToLower(r.body)
		for _, bad := range []string{"<script", "javascript:", "onclick", "onerror", "<link", "src=", "href=", "clavis", "demo-room"} {
			if strings.Contains(low, bad) {
				t.Errorf("%s %s: page contains %q", tc.method, tc.path, bad)
			}
		}
		if !strings.Contains(r.body, "<h1>") || !strings.Contains(r.body, "maintenance") {
			t.Errorf("%s %s: not the maintenance page: %q", tc.method, tc.path, r.body)
		}
	}
}

// The product name is configuration: it is escaped, never interpreted as markup.
func TestP6T11MaintenancePageEscapesName(t *testing.T) {
	cfg := config.Default()
	cfg.Brand.App.Name = `<img src=x onerror=alert(1)>`
	h := New(Options{FS: os.DirFS("testdata/dist"), Config: func() *config.Config { return cfg }, Maintenance: func() bool { return true }})
	r := t07Do(t, h, "GET", "/", nil)
	if strings.Contains(r.body, "<img") || !strings.Contains(r.body, "&lt;img") {
		t.Fatalf("name not escaped: %q", r.body)
	}
}

// Off, nothing changes: the shell is served.
func TestP6T11MaintenanceOffServesShell(t *testing.T) {
	on := false
	h := New(Options{FS: os.DirFS("testdata/dist"), Maintenance: func() bool { return on }})
	if r := t07Do(t, h, "GET", "/newcall", nil); r.StatusCode != 200 || r.Header.Get("Retry-After") != "" {
		t.Fatalf("off: %d %q", r.StatusCode, r.Header.Get("Retry-After"))
	}
	on = true
	if r := t07Do(t, h, "GET", "/newcall", nil); r.StatusCode != 503 {
		t.Fatalf("on: %d", r.StatusCode)
	}
}
