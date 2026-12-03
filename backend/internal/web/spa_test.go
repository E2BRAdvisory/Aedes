package web

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// t07Handler serves the fixture bundle with a config tweaked by mod.
func t07Handler(t *testing.T, mod func(*config.Config)) *Handler {
	t.Helper()
	cfg := config.Default()
	if mod != nil {
		mod(cfg)
	}
	return New(Options{FS: os.DirFS("testdata/dist"), Config: func() *config.Config { return cfg }})
}

type t07Resp struct {
	*http.Response
	body string
}

func t07Do(t *testing.T, h http.Handler, method, target string, hdr map[string]string) t07Resp {
	t.Helper()
	req := httptest.NewRequest(method, "http://aedes.test/", nil)
	// Set the raw path: httptest.NewRequest would reject or normalise some hostile targets.
	u := *req.URL
	pathPart, query, _ := strings.Cut(target, "?")
	u.RawQuery = query
	u.Path = pathPart
	u.RawPath = ""
	req.URL = &u
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	res := rec.Result()
	b, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	return t07Resp{res, string(b)}
}

func TestSPA(t *testing.T) {
	h := t07Handler(t, nil)
	cases := []struct {
		name, path string
		status     int
		cache      string
		ctype      string
	}{
		{"root", "/", 200, "no-store", "text/html; charset=utf-8"},
		{"newcall", "/newcall", 200, "no-store", "text/html; charset=utf-8"},
		{"login", "/login", 200, "no-store", ""},
		{"logged", "/logged", 200, "no-store", ""},
		{"activeRooms", "/activeRooms", 200, "no-store", ""},
		{"customizeRoom", "/customizeRoom", 200, "no-store", ""},
		{"icetest", "/icetest", 200, "no-store", ""},
		{"privacy", "/privacy", 200, "no-store", ""},
		{"about", "/about", 200, "no-store", ""},
		{"widget", "/widget", 200, "no-store", ""},
		{"maker", "/maker", 200, "no-store", ""},
		{"trailing slash", "/about/", 200, "no-store", ""},
		{"join room", "/join/demo-room", 200, "no-store", ""},
		{"join room with query", "/join/demo-room?x=1", 200, "no-store", ""},
		{"join reserved id", "/join/api", 404, "no-store", ""},
		{"join reserved id mixed case", "/join/Login", 404, "no-store", ""},
		{"join invalid id", "/join/-bad", 404, "no-store", ""},
		{"join too deep", "/join/a/b", 404, "no-store", ""},
		{"app route with child", "/login/x", 404, "no-store", ""},
		{"unknown page", "/nope", 404, "no-store", "text/html; charset=utf-8"},
		{"missing asset", "/assets/nope.js", 404, "no-store", "text/html; charset=utf-8"},
		{"missing file in static dir", "/fonts/none.woff2", 404, "no-store", ""},
		{"hashed js", "/assets/app-abc123.js", 200, immutableCache, "text/javascript; charset=utf-8"},
		{"hashed css", "/assets/app-abc123.css", 200, immutableCache, "text/css; charset=utf-8"},
		{"stable file", "/favicon.svg", 200, "no-cache", "image/svg+xml"},
		{"icon set: ico", "/favicon.ico", 200, "no-cache", "image/x-icon"},
		{"icon set: web manifest", "/site.webmanifest", 200, "no-cache", "application/manifest+json"},
		{"icon set: apple touch icon", "/apple-touch-icon.png", 200, "no-cache", "image/png"},
		{"icon set: Open Graph card", "/og-image.png", 200, "no-cache", "image/png"},
		{"third party entry", "/embed/widget.js", 200, "no-cache", "text/javascript; charset=utf-8"},
		{"manifest", "/asset-manifest.json", 200, "no-cache", "application/json"},
		{"mattermost alias", "/mattermost/icon.svg", 200, "no-cache", "image/svg+xml"},
		{"mattermost alias missing", "/mattermost/none.svg", 404, "no-store", ""},
		{"mattermost bare", "/mattermost", 404, "no-store", ""},
		{"template not served", "/index.html", 404, "no-store", "text/html; charset=utf-8"},
		{"directory", "/assets", 404, "no-store", ""},
		{"directory slash", "/assets/", 404, "no-store", ""},
		{"precompressed sibling direct", "/assets/app-abc123.js.br", 404, "no-store", ""},
		{"gz sibling direct", "/assets/app-abc123.js.gz", 404, "no-store", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for _, m := range []string{http.MethodGet, http.MethodHead} {
				r := t07Do(t, h, m, tc.path, nil)
				if r.StatusCode != tc.status {
					t.Fatalf("%s %s: status %d, want %d", m, tc.path, r.StatusCode, tc.status)
				}
				if got := r.Header.Get("Cache-Control"); got != tc.cache {
					t.Errorf("%s Cache-Control %q, want %q", m, got, tc.cache)
				}
				if tc.ctype != "" && r.Header.Get("Content-Type") != tc.ctype {
					t.Errorf("%s Content-Type %q, want %q", m, r.Header.Get("Content-Type"), tc.ctype)
				}
				if m == http.MethodHead && r.body != "" {
					t.Errorf("HEAD returned a body")
				}
			}
		})
	}
}

func TestSPA404CarriesShell(t *testing.T) {
	h := t07Handler(t, nil)
	r := t07Do(t, h, "GET", "/assets/nope.js", nil)
	if r.StatusCode != 404 || !strings.Contains(r.body, `<div id="root">`) || !strings.Contains(r.body, "app-abc123.js") {
		t.Fatalf("404 must carry the SPA shell, got %d %q", r.StatusCode, r.body)
	}
}

func TestSPAMethods(t *testing.T) {
	h := t07Handler(t, nil)
	for _, m := range []string{"POST", "PUT", "DELETE", "PATCH"} {
		r := t07Do(t, h, m, "/", nil)
		if r.StatusCode != 405 || r.Header.Get("Allow") != "GET, HEAD" {
			t.Errorf("%s: %d allow=%q", m, r.StatusCode, r.Header.Get("Allow"))
		}
	}
}

func TestSPAPathHardening(t *testing.T) {
	fsys := fstest.MapFS{
		"index.html":      {Data: []byte("<html>{{ .Title }}</html>")},
		".secret":         {Data: []byte("TOPSECRET")},
		"assets/.hidden":  {Data: []byte("TOPSECRET")},
		".git/config":     {Data: []byte("TOPSECRET")},
		"assets/ok-1.js":  {Data: []byte("ok")},
		"sub/dir/file.js": {Data: []byte("ok")},
	}
	h := New(Options{FS: fsys})
	paths := []string{
		"/.secret", "/assets/.hidden", "/.git/config", "/assets/../.secret", "/../etc/passwd", "/assets/../../x",
		"//assets/ok-1.js", "/assets//ok-1.js", "/assets/./ok-1.js", "/assets\\ok-1.js", "/assets/ok-1.js\x00.png",
		"/assets/%2e%2e/.secret", "/./", "/join//demo", "//", "/assets/ok-1.js/",
	}
	for _, p := range paths {
		r := t07Do(t, h, "GET", p, nil)
		if r.StatusCode != 404 || strings.Contains(r.body, "TOPSECRET") {
			t.Errorf("%q: status %d body %q", p, r.StatusCode, r.body)
		}
	}
	// Percent-encoded traversal as the real server parses it (RawPath kept, Path decoded).
	srv := httptest.NewServer(h)
	defer srv.Close()
	for _, p := range []string{"/..%2f.secret", "/assets/..%2f.secret", "/%2e%2e/.secret", "/assets/%2e%2e%2f%2e%2e%2f.secret", "/%2esecret"} {
		req, _ := http.NewRequest("GET", srv.URL+p, nil)
		res, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode != 404 || strings.Contains(string(b), "TOPSECRET") {
			t.Errorf("%q: status %d", p, res.StatusCode)
		}
	}
	if r := t07Do(t, h, "GET", "/assets/ok-1.js", nil); r.StatusCode != 200 || r.body != "ok" {
		t.Errorf("control file not served: %d", r.StatusCode)
	}
}

func TestSPAConditionalAndRange(t *testing.T) {
	h := t07Handler(t, nil)
	r := t07Do(t, h, "GET", "/assets/app-abc123.css", nil)
	etag := r.Header.Get("ETag")
	if etag == "" {
		t.Fatal("no ETag")
	}
	if r2 := t07Do(t, h, "GET", "/assets/app-abc123.css", map[string]string{"If-None-Match": etag}); r2.StatusCode != 304 {
		t.Errorf("If-None-Match: %d", r2.StatusCode)
	}
	if r3 := t07Do(t, h, "GET", "/assets/app-abc123.css", map[string]string{"Range": "bytes=0-3"}); r3.StatusCode != 206 || len(r3.body) != 4 {
		t.Errorf("Range: %d %q", r3.StatusCode, r3.body)
	}
}

func TestSPAEmptyBundlePlaceholder(t *testing.T) {
	for _, fsys := range []fstest.MapFS{{}, {".keep": {}}} {
		h := New(Options{FS: fsys})
		r := t07Do(t, h, "GET", "/", nil)
		if r.StatusCode != 200 || !strings.Contains(r.body, "not built") {
			t.Errorf("placeholder: %d %q", r.StatusCode, r.body)
		}
		if r := t07Do(t, h, "GET", "/missing.js", nil); r.StatusCode != 404 {
			t.Errorf("missing on empty bundle: %d", r.StatusCode)
		}
		if r := t07Do(t, h, "GET", "/.keep", nil); r.StatusCode != 404 {
			t.Errorf(".keep served: %d", r.StatusCode)
		}
	}
	// The embedded bundle of a checkout without a frontend build must not panic either.
	if r := t07Do(t, New(Options{}), "GET", "/join/demo", nil); r.StatusCode != 200 && r.StatusCode != 404 {
		t.Errorf("embedded: %d", r.StatusCode)
	}
}

func TestSPADevDir(t *testing.T) {
	dir := t.TempDir()
	write := func(name, data string) {
		if err := os.WriteFile(dir+"/"+name, []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("index.html", "<html>{{ .Title }}</html>")
	write("a.js", "v1")
	h := New(Options{DevDir: dir})
	defer func() { _ = h.Close() }()
	if r := t07Do(t, h, "GET", "/a.js", nil); r.body != "v1" {
		t.Fatalf("got %q", r.body)
	}
	write("a.js", "v2")
	if r := t07Do(t, h, "GET", "/a.js", nil); r.body != "v2" {
		t.Errorf("dev mode must not cache, got %q", r.body)
	}
	if r := t07Do(t, h, "GET", "/", nil); r.body != "<html>Aedes</html>" {
		t.Errorf("dev index: %q", r.body)
	}
	if got := DevDirFromEnv(func(k string) string {
		if k == "AEDES_WEB_DEV_DIR" {
			return "/x"
		}
		return ""
	}); got != "/x" {
		t.Errorf("DevDirFromEnv: %q", got)
	}
}

func TestSPAMaintenanceHook(t *testing.T) {
	on := true
	h := New(Options{FS: os.DirFS("testdata/dist"), Maintenance: func() bool { return on }})
	if r := t07Do(t, h, "GET", "/", nil); r.StatusCode != 503 {
		t.Errorf("maintenance: %d", r.StatusCode)
	}
	on = false
	if r := t07Do(t, h, "GET", "/", nil); r.StatusCode != 200 {
		t.Errorf("after: %d", r.StatusCode)
	}
}

func TestSPANoSecretsInShell(t *testing.T) {
	h := t07Handler(t, func(c *config.Config) { c.Server.PublicURL = "https://meet.example.com" })
	for _, p := range []string{"/", "/join/demo-room", "/nope"} {
		r := t07Do(t, h, "GET", p+"#clavis=SECRETKEY", nil)
		if strings.Contains(strings.ToLower(r.body), "clavis") || strings.Contains(r.body, "demo-room") {
			t.Errorf("%s leaks request-derived data: %q", p, r.body)
		}
	}
}

func TestPrecompressed(t *testing.T) {
	on := t07Handler(t, func(c *config.Config) { c.HTTP.Compression = true })
	const p = "/assets/app-abc123.js"
	br, _ := os.ReadFile("testdata/dist/assets/app-abc123.js.br")
	gz, _ := os.ReadFile("testdata/dist/assets/app-abc123.js.gz")
	raw, _ := os.ReadFile("testdata/dist/assets/app-abc123.js")
	cases := []struct {
		name, ae, enc, want string
	}{
		{"brotli preferred", "gzip, br", "br", string(br)},
		{"gzip only", "gzip", "gzip", string(gz)},
		{"br q=0 falls to gzip", "br;q=0, gzip", "gzip", string(gz)},
		{"wildcard", "*", "br", string(br)},
		{"identity", "identity", "", string(raw)},
		{"none", "", "", string(raw)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := t07Do(t, on, "GET", p, map[string]string{"Accept-Encoding": tc.ae})
			if r.StatusCode != 200 || r.Header.Get("Content-Encoding") != tc.enc || r.body != tc.want {
				t.Fatalf("status %d enc %q body %q", r.StatusCode, r.Header.Get("Content-Encoding"), r.body)
			}
			if r.Header.Get("Vary") != "Accept-Encoding" {
				t.Errorf("Vary %q", r.Header.Get("Vary"))
			}
			if r.Header.Get("Content-Type") != "text/javascript; charset=utf-8" {
				t.Errorf("Content-Type %q", r.Header.Get("Content-Type"))
			}
		})
	}
	// Distinct ETags per representation, so a cache never mixes them up.
	a := t07Do(t, on, "GET", p, map[string]string{"Accept-Encoding": "br"}).Header.Get("ETag")
	b := t07Do(t, on, "GET", p, map[string]string{"Accept-Encoding": "gzip"}).Header.Get("ETag")
	c := t07Do(t, on, "GET", p, nil).Header.Get("ETag")
	if a == b || a == c || b == c {
		t.Errorf("ETags must differ: %s %s %s", a, b, c)
	}
	// Compression disabled by config: identity even when the client asks.
	off := t07Handler(t, func(c *config.Config) { c.HTTP.Compression = false })
	if r := t07Do(t, off, "GET", p, map[string]string{"Accept-Encoding": "br"}); r.Header.Get("Content-Encoding") != "" || r.body != string(raw) {
		t.Errorf("compression=false still encoded")
	}
}

func TestPrecompressedGzipFallback(t *testing.T) {
	h := t07Handler(t, func(c *config.Config) { c.HTTP.Compression = true })
	// The css has no precompressed siblings and is above the threshold: gzip on the fly.
	r := t07Do(t, h, "GET", "/assets/app-abc123.css", map[string]string{"Accept-Encoding": "gzip"})
	if r.Header.Get("Content-Encoding") != "gzip" || r.Header.Get("Vary") != "Accept-Encoding" {
		t.Fatalf("enc %q vary %q", r.Header.Get("Content-Encoding"), r.Header.Get("Vary"))
	}
	if len(r.body) >= 1500 || r.body[:2] != "\x1f\x8b" {
		t.Errorf("not a smaller gzip stream (%d bytes)", len(r.body))
	}
	// Small file and non compressible type are left alone; the HTML shell is gzipped too.
	if r := t07Do(t, h, "GET", "/favicon.svg", map[string]string{"Accept-Encoding": "gzip"}); r.Header.Get("Content-Encoding") != "" {
		t.Errorf("tiny file gzipped")
	}
	if r := t07Do(t, h, "GET", "/", map[string]string{"Accept-Encoding": "gzip"}); r.Header.Get("Content-Encoding") != "gzip" {
		t.Errorf("shell not gzipped")
	}
}

func TestSPAConcurrent(t *testing.T) {
	h := t07Handler(t, func(c *config.Config) { c.HTTP.Compression = true })
	done := make(chan struct{})
	for i := 0; i < 8; i++ {
		go func() {
			defer func() { done <- struct{}{} }()
			for _, p := range []string{"/", "/assets/app-abc123.css", "/join/x1", "/nope", "/robots.txt"} {
				t07Do(t, h, "GET", p, map[string]string{"Accept-Encoding": "gzip"})
			}
		}()
	}
	for i := 0; i < 8; i++ {
		<-done
	}
}

func TestSPADevDirSymlinkEscape(t *testing.T) {
	outside := t.TempDir()
	if err := os.WriteFile(outside+"/secret.txt", []byte("TOPSECRET"), 0o600); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.WriteFile(dir+"/index.html", []byte("<html>{{ .Title }}</html>"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside+"/secret.txt", dir+"/link.txt"); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if err := os.Symlink(outside, dir+"/linkdir"); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	h := New(Options{DevDir: dir})
	defer func() { _ = h.Close() }()
	for _, p := range []string{"/link.txt", "/linkdir/secret.txt"} {
		if r := t07Do(t, h, "GET", p, nil); r.StatusCode != 404 || strings.Contains(r.body, "TOPSECRET") {
			t.Errorf("%s: %d %q", p, r.StatusCode, r.body)
		}
	}
}
