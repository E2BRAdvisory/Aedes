package web

import (
	"net/http"
	"net/url"
	"strings"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// publicBase returns scheme://host[/prefix] of server.public_url with no trailing slash, or "" when the value is not
// an absolute http(s) URL. Userinfo, query and fragment are dropped.
func publicBase(cfg *config.Config) string {
	u, err := url.Parse(strings.TrimSpace(cfg.Server.PublicURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host + strings.TrimRight(u.EscapedPath(), "/")
}

// robotsTxt renders /robots.txt: room URLs and the API are never indexed.
func robotsTxt(cfg *config.Config) string {
	var b strings.Builder
	b.WriteString("User-agent: *\nDisallow: /join/\nDisallow: /api/\n")
	if base := publicBase(cfg); base != "" {
		b.WriteString("Sitemap: " + base + "/sitemap.xml\n")
	}
	return b.String()
}

func (h *Handler) serveRobots(w http.ResponseWriter, r *http.Request, cfg *config.Config) {
	h.writeText(w, r, "text/plain; charset=utf-8", []byte(robotsTxt(cfg)))
}
