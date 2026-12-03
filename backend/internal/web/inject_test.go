package web

import (
	"bytes"
	"encoding/json"
	"html"
	"regexp"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/buildinfo"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

const t07Hostile = `</script><script>alert(1)</script><!-- "'><img src=x onerror=alert(1)> &amp; \u2028`

func t07HostileCfg(c *config.Config) {
	c.Server.PublicURL = "https://meet.example.com/"
	c.Brand.App.Name = t07Hostile
	c.Brand.App.Title = t07Hostile
	c.Brand.App.Description = t07Hostile
	c.Brand.App.JoinDescription = "join " + t07Hostile
	c.Brand.OG = config.StringMap{"type": t07Hostile, "site_name": t07Hostile, "title": t07Hostile,
		"description": t07Hostile, "image": "javascript:alert(1)", "url": "https://x.example/\"><script>"}
	c.Brand.Site = config.StringMap{"apple_touch_icon_path": "data:text/html,<script>"}
}

func TestInject(t *testing.T) {
	h := t07Handler(t, t07HostileCfg)
	for _, p := range []string{"/", "/about", "/join/demo-room", "/nope"} {
		r := t07Do(t, h, "GET", p, nil)
		b := r.body
		// The only <script> elements are the module entry and the JSON-LD block; nothing injected survives.
		if n := strings.Count(b, "<script"); n < 1 || n > 2 {
			t.Errorf("%s: %d <script elements", p, n)
		}
		if strings.Count(b, "</script>") != strings.Count(b, "<script") {
			t.Errorf("%s: unbalanced script tags", p)
		}
		for _, bad := range []string{"<script>alert", "</script><script", "<img", "javascript:", "data:text/html", `"><script>`} {
			if strings.Contains(b, bad) {
				t.Errorf("%s: contains %q:\n%s", p, bad, b)
			}
		}
		if strings.Contains(b, "<!--") {
			t.Errorf("%s: html comment in output", p)
		}
		if !strings.Contains(b, "&lt;/script&gt;") {
			t.Errorf("%s: title not escaped as text", p)
		}
	}
}

var t07LD = regexp.MustCompile(`(?s)<script type="application/ld\+json">(.*?)</script>`)

func TestInjectJSONLD(t *testing.T) {
	h := t07Handler(t, t07HostileCfg)
	r := t07Do(t, h, "GET", "/", nil)
	m := t07LD.FindStringSubmatch(r.body)
	if m == nil {
		t.Fatalf("no JSON-LD block:\n%s", r.body)
	}
	if strings.ContainsAny(m[1], "<>") || strings.Contains(m[1], "<!--") {
		t.Errorf("raw angle bracket in JSON-LD: %s", m[1])
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(m[1]), &doc); err != nil {
		t.Fatalf("JSON-LD does not parse: %v\n%s", err, m[1])
	}
	if doc["@type"] != "WebApplication" || doc["name"] != t07Hostile || doc["url"] != "https://meet.example.com/" {
		t.Errorf("unexpected doc %v", doc)
	}
	// Room pages and the 404 carry no structured data and no canonical.
	for _, p := range []string{"/join/demo-room", "/nope"} {
		b := t07Do(t, h, "GET", p, nil).body
		if strings.Contains(b, "ld+json") || strings.Contains(b, `rel="canonical"`) || strings.Contains(b, "og:url") {
			t.Errorf("%s must not be indexable data: %s", p, b)
		}
	}
}

func TestInjectFields(t *testing.T) {
	h := t07Handler(t, func(c *config.Config) {
		c.Server.PublicURL = "https://meet.example.com"
		c.Brand.App.Name = "Acme"
		c.Brand.App.Title = "Acme Meet"
		c.Brand.App.Description = "Calls"
		c.Brand.App.JoinDescription = "Join a call"
		c.Brand.OG = config.StringMap{"image": "https://cdn.example.com/og.png", "title": "OG T"}
		c.Brand.Site = config.StringMap{"apple_touch_icon_path": "/icons/a.png"}
	})
	b := t07Do(t, h, "GET", "/about", nil).body
	for _, want := range []string{
		"<title>Acme Meet</title>", `content="Calls"`, `<link rel="canonical" href="https://meet.example.com/about"`,
		`<meta name="aedes-version" content="` + html.EscapeString(buildinfo.Version) + `"`,
		`href="/icons/a.png"`, `property="og:type" content="website"`, `property="og:site_name" content="Acme"`,
		`property="og:title" content="OG T"`, `property="og:image" content="https://cdn.example.com/og.png"`,
		`property="og:url" content="https://meet.example.com/about"`,
	} {
		if !strings.Contains(b, want) {
			t.Errorf("missing %q in\n%s", want, b)
		}
	}
	if j := t07Do(t, h, "GET", "/join/room1", nil).body; !strings.Contains(j, `content="Join a call"`) {
		t.Errorf("join description not used: %s", j)
	}
}

// The visual identity ships its own touch icon and Open Graph card: they are injected unless the operator replaces or silences them.
func TestInjectBrandIconDefaults(t *testing.T) {
	b := t07Do(t, t07Handler(t, nil), "GET", "/about", nil).body
	for _, want := range []string{`<link rel="apple-touch-icon" href="/apple-touch-icon.png"`, `property="og:image" content="/og-image.png"`} {
		if !strings.Contains(b, want) {
			t.Errorf("default without public_url: missing %q in\n%s", want, b)
		}
	}
	h := t07Handler(t, func(c *config.Config) { c.Server.PublicURL = "https://meet.example.com/app/" })
	if got := t07Do(t, h, "GET", "/join/room1", nil).body; !strings.Contains(got, `property="og:image" content="https://meet.example.com/app/og-image.png"`) {
		t.Errorf("og:image must be absolute behind public_url:\n%s", got)
	}
	// Present-but-empty silences the tag; a value replaces the default; an unsafe value is dropped, not replaced by the default.
	h = t07Handler(t, func(c *config.Config) {
		c.Brand.Site = config.StringMap{"apple_touch_icon_path": ""}
		c.Brand.OG = config.StringMap{"image": "javascript:alert(1)"}
	})
	if got := t07Do(t, h, "GET", "/about", nil).body; strings.Contains(got, "apple-touch-icon") || strings.Contains(got, "og:image") {
		t.Errorf("silenced icons still rendered:\n%s", got)
	}
}

func TestInjectDisabledAndNoPublicURL(t *testing.T) {
	h := t07Handler(t, func(c *config.Config) {
		c.Brand.HTML.Injection = false
		c.Brand.App.Title = "Custom"
		c.Server.PublicURL = "https://meet.example.com"
	})
	b := t07Do(t, h, "GET", "/", nil).body
	if strings.Contains(b, "Custom") || strings.Contains(b, "canonical") || strings.Contains(b, "ld+json") {
		t.Errorf("injection disabled but brand data present:\n%s", b)
	}
	h = t07Handler(t, nil)
	b = t07Do(t, h, "GET", "/", nil).body
	if strings.Contains(b, "canonical") || strings.Contains(b, "og:url") {
		t.Errorf("canonical without public_url:\n%s", b)
	}
}

func TestInjectCachedPerConfigGeneration(t *testing.T) {
	cfg := config.Default()
	cfg.Brand.App.Title = "One"
	cur := cfg
	h := New(Options{FS: t07FS(), Config: func() *config.Config { return cur }})
	if !strings.Contains(t07Do(t, h, "GET", "/", nil).body, "<title>One</title>") {
		t.Fatal("first render")
	}
	// Same pointer mutated in place: still the cached render (the cache key is the generation, not the content).
	cfg.Brand.App.Title = "Mutated"
	if !strings.Contains(t07Do(t, h, "GET", "/", nil).body, "<title>One</title>") {
		t.Error("render not cached")
	}
	next := config.Default()
	next.Brand.App.Title = "Two"
	cur = next
	if !strings.Contains(t07Do(t, h, "GET", "/", nil).body, "<title>Two</title>") {
		t.Error("new config generation not rendered")
	}
}

func TestInjectSafeURL(t *testing.T) {
	for in, want := range map[string]string{
		"https://a.example/x?y=1": "https://a.example/x?y=1", "http://a.example": "http://a.example", "/x/y.png": "/x/y.png",
		"//evil.example/x": "", "javascript:alert(1)": "", "data:text/html,x": "", "ftp://a.example": "", "": "",
		"/x\\y": "", "/x y": "", "https://": "", "/x\ny": "",
	} {
		if got := safeURL(in); got != want {
			t.Errorf("safeURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestInjectCleanText(t *testing.T) {
	if got := cleanText("a\nb\x00c\u2028d", 50); got != "abcd" {
		t.Errorf("control chars kept: %q", got)
	}
	if got := cleanText(strings.Repeat("é", 400), 11); len(got) > 11 || got == "" || strings.ContainsRune(got, 0xfffd) {
		t.Errorf("bad truncation %q", got)
	}
}

func TestInjectEscapeJSONForScript(t *testing.T) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	in := map[string]string{"a": "</script><!-- x --> & \u2028 \u2029 y"}
	if err := enc.Encode(in); err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(buf.Bytes(), []byte("</script>")) {
		t.Fatal("test input must contain a raw </script>")
	}
	out := escapeJSONForScript(buf.Bytes())
	for _, bad := range []string{"<", ">", "&", "\u2028", "\u2029"} {
		if bytes.Contains(out, []byte(bad)) {
			t.Errorf("output still contains %q: %s", bad, out)
		}
	}
	var back map[string]string
	if err := json.Unmarshal(out, &back); err != nil || back["a"] != in["a"] {
		t.Errorf("escaping changed the value: %v %v", err, back)
	}
}
