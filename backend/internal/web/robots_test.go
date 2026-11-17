package web

import (
	"encoding/xml"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

func t07FS() fstest.MapFS {
	return fstest.MapFS{"index.html": {Data: []byte("<title>{{ .Title }}</title>")}}
}

func TestRobots(t *testing.T) {
	r := t07Do(t, t07Handler(t, nil), "GET", "/robots.txt", nil)
	if r.StatusCode != 200 || !strings.HasPrefix(r.Header.Get("Content-Type"), "text/plain") {
		t.Fatalf("%d %q", r.StatusCode, r.Header.Get("Content-Type"))
	}
	if r.body != "User-agent: *\nDisallow: /join/\nDisallow: /api/\n" {
		t.Errorf("body %q", r.body)
	}
	r = t07Do(t, t07Handler(t, func(c *config.Config) { c.Server.PublicURL = "https://meet.example.com/app/" }), "GET", "/robots.txt", nil)
	if !strings.Contains(r.body, "Sitemap: https://meet.example.com/app/sitemap.xml\n") {
		t.Errorf("sitemap line missing: %q", r.body)
	}
	if r := t07Do(t, t07Handler(t, func(c *config.Config) { c.Server.PublicURL = "javascript:x" }), "GET", "/robots.txt", nil); strings.Contains(r.body, "Sitemap") {
		t.Errorf("unsafe public_url reflected: %q", r.body)
	}
	if r := t07Do(t, t07Handler(t, nil), "HEAD", "/robots.txt", nil); r.StatusCode != 200 || r.body != "" {
		t.Errorf("HEAD: %d %q", r.StatusCode, r.body)
	}
}

func TestSitemap(t *testing.T) {
	h := t07Handler(t, func(c *config.Config) { c.Server.PublicURL = "https://meet.example.com/?a=1&b=2" })
	r := t07Do(t, h, "GET", "/sitemap.xml", nil)
	if r.StatusCode != 200 || !strings.HasPrefix(r.Header.Get("Content-Type"), "application/xml") {
		t.Fatalf("%d %q", r.StatusCode, r.Header.Get("Content-Type"))
	}
	var doc struct {
		URLs []string `xml:"url>loc"`
	}
	if err := xml.Unmarshal([]byte(r.body), &doc); err != nil {
		t.Fatalf("invalid XML: %v\n%s", err, r.body)
	}
	want := []string{"https://meet.example.com/", "https://meet.example.com/about", "https://meet.example.com/privacy"}
	if strings.Join(doc.URLs, ",") != strings.Join(want, ",") {
		t.Errorf("urls %v", doc.URLs)
	}
	if strings.Contains(r.body, "/join") {
		t.Error("room URLs listed")
	}
	// A public_url with XML metacharacters in the path is escaped, not injected.
	h = t07Handler(t, func(c *config.Config) { c.Server.PublicURL = "https://meet.example.com/a<b>&c" })
	r = t07Do(t, h, "GET", "/sitemap.xml", nil)
	if err := xml.Unmarshal([]byte(r.body), &doc); err != nil {
		t.Errorf("hostile public_url broke the XML: %v\n%s", err, r.body)
	}
	// Without public_url there is nothing absolute to publish: real 404.
	if r := t07Do(t, t07Handler(t, nil), "GET", "/sitemap.xml", nil); r.StatusCode != 404 {
		t.Errorf("no public_url: %d", r.StatusCode)
	}
}
