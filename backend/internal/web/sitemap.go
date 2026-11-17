package web

import (
	"bytes"
	"encoding/xml"
	"net/http"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// sitemapPaths are the public landing pages. Room URLs are never listed.
var sitemapPaths = []string{"/", "/about", "/privacy"}

// sitemapXML renders /sitemap.xml, or nil when server.public_url is not set (a sitemap needs absolute URLs, and the
// Host header of the request is not trusted to build them).
func sitemapXML(cfg *config.Config) []byte {
	base := publicBase(cfg)
	if base == "" {
		return nil
	}
	var b bytes.Buffer
	b.WriteString(xml.Header)
	b.WriteString(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` + "\n")
	for _, p := range sitemapPaths {
		b.WriteString("  <url><loc>")
		// EscapeText only fails when the writer does; a bytes.Buffer never does.
		_ = xml.EscapeText(&b, []byte(base+p))
		b.WriteString("</loc></url>\n")
	}
	b.WriteString("</urlset>\n")
	return b.Bytes()
}

func (h *Handler) serveSitemap(w http.ResponseWriter, r *http.Request, cfg *config.Config) {
	body := sitemapXML(cfg)
	if body == nil {
		h.notFound(w, r, cfg)
		return
	}
	h.writeText(w, r, "application/xml; charset=utf-8", body)
}
