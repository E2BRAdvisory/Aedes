package web

import (
	"bytes"
	"encoding/json"
	"html/template"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/buildinfo"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// Page kinds rendered from index.html. A kind is the only per-request input of the injection and it comes from the
// closed route table, never from the request path: no part of the URL (room slug included) reaches the HTML.
const (
	kindJoin     = "join"
	kindNotFound = "404"
)

// pageData is the flat field set of the index.html template (KNOWN_PLACEHOLDERS in frontend/build.mjs).
type pageData struct {
	Title, Description, Canonical, AppVersion, AppleTouchIcon  string
	OGType, OGSiteName, OGTitle, OGDescription, OGImage, OGURL string
	// JSONLD is marshalled JSON with <, > and & escaped, so it cannot close the script element or open a comment.
	JSONLD template.JS
}

const (
	maxTitleLen = 200
	maxDescLen  = 500
)

// cleanText drops control characters (newlines included), invalid UTF-8 and caps the length in bytes.
func cleanText(s string, limit int) string {
	s = strings.ToValidUTF8(s, "")
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r < 0xa0) || r == ' ' || r == ' ' {
			return -1
		}
		return r
	}, s)
	s = strings.TrimSpace(s)
	if len(s) > limit {
		s = s[:limit]
		for !utf8.ValidString(s) {
			s = s[:len(s)-1]
		}
	}
	return s
}

// The icon and the Open Graph card of the Aedes visual identity, served from the bundle (frontend/public). A deployment
// replaces them with brand.site.apple_touch_icon_path and brand.og.image; setting either to an empty string turns it off.
const (
	defaultAppleTouchIcon = "/apple-touch-icon.png"
	defaultOGImage        = "/og-image.png"
)

// brandAsset reads an open-section key: absent means the default, present means what the operator wrote (an empty or unsafe
// value gives "", so the tag disappears).
func brandAsset(section config.StringMap, key, def string) string {
	v, ok := section[key]
	if !ok {
		return def
	}
	return safeURL(v)
}

// safeURL accepts an absolute http(s) URL or a root-relative path and returns "" for anything else (javascript:,
// data:, protocol-relative, backslashes, control characters).
func safeURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > 2048 || strings.ContainsAny(raw, "\\ \t\r\n\x00") {
		return ""
	}
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			return ""
		}
	}
	if strings.HasPrefix(raw, "/") {
		if strings.HasPrefix(raw, "//") {
			return ""
		}
		return raw
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ""
	}
	return raw
}

func firstNonEmpty(vs ...string) string {
	for _, v := range vs {
		if v != "" {
			return v
		}
	}
	return ""
}

// buildPageData computes the template data of one page kind. kind is a route path ("/about"), kindJoin or kindNotFound.
func buildPageData(cfg *config.Config, kind string) pageData {
	brand := cfg.Brand
	name := firstNonEmpty(cleanText(brand.App.Name, maxTitleLen), "Aedes")
	d := pageData{
		Title:      name,
		AppVersion: cleanText(buildinfo.Version, 64),
		OGType:     "website",
		OGSiteName: name,
	}
	d.OGTitle = d.Title
	if !brand.HTML.Injection {
		return d
	}
	d.Title = firstNonEmpty(cleanText(brand.App.Title, maxTitleLen), name)
	d.Description = cleanText(brand.App.Description, maxDescLen)
	if kind == kindJoin {
		d.Description = firstNonEmpty(cleanText(brand.App.JoinDescription, maxDescLen), d.Description)
	}
	d.AppleTouchIcon = brandAsset(brand.Site, "apple_touch_icon_path", defaultAppleTouchIcon)
	d.OGType = firstNonEmpty(cleanText(brand.OG["type"], 64), "website")
	d.OGSiteName = firstNonEmpty(cleanText(brand.OG["site_name"], maxTitleLen), name)
	d.OGTitle = firstNonEmpty(cleanText(brand.OG["title"], maxTitleLen), d.Title)
	d.OGDescription = firstNonEmpty(cleanText(brand.OG["description"], maxDescLen), d.Description)
	d.OGImage = brandAsset(brand.OG, "image", defaultOGImage)
	if d.OGImage == defaultOGImage {
		// Link previews need an absolute URL; behind no public_url the root-relative path is the best that can be said.
		d.OGImage = publicBase(cfg) + defaultOGImage
	}
	d.OGURL = safeURL(brand.OG["url"])
	if kind == kindJoin || kind == kindNotFound {
		// Room URLs are private and a 404 has no identity: no canonical, no og:url override, no structured data.
		d.OGURL = ""
		return d
	}
	if base := publicBase(cfg); base != "" {
		d.Canonical = base + kind
		if d.OGURL == "" {
			d.OGURL = d.Canonical
		}
	}
	d.JSONLD = jsonLD(d)
	return d
}

// jsonLD marshals the WebApplication structured data. encoding/json escapes <, > and & (and U+2028/9) as \u00XX, so
// the result cannot contain "</script" or "<!--"; the replace below keeps that true even if that default changes.
func jsonLD(d pageData) template.JS {
	doc := map[string]any{
		"@context":            "https://schema.org",
		"@type":               "WebApplication",
		"name":                d.OGSiteName,
		"description":         d.Description,
		"applicationCategory": "CommunicationApplication",
		"operatingSystem":     "Any",
		"softwareVersion":     d.AppVersion,
	}
	if d.Canonical != "" {
		doc["url"] = d.Canonical
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		return ""
	}
	raw = escapeJSONForScript(raw)
	return template.JS(raw) // #nosec G203 -- marshalled JSON with every "<" escaped; see above
}

// renderIndex executes the index.html template for one page kind.
func renderIndex(tpl *template.Template, cfg *config.Config, kind string) ([]byte, error) {
	var b bytes.Buffer
	if err := tpl.Execute(&b, buildPageData(cfg, kind)); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

// escapeJSONForScript rewrites <, >, & and U+2028/U+2029 as JSON \u escapes, so that JSON produced with HTML escaping
// disabled cannot close the script element, open a comment ("<!--", "-->") or break a JS line.
func escapeJSONForScript(raw []byte) []byte {
	for _, r := range [][2]string{
		{"<", `\u003c`}, {">", `\u003e`}, {"&", `\u0026`}, {"\u2028", `\u2028`}, {"\u2029", `\u2029`},
	} {
		raw = bytes.ReplaceAll(raw, []byte(r[0]), []byte(r[1]))
	}
	return raw
}
