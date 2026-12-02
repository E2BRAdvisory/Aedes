package middleware

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// SecurityHeadersConfig drives SecurityHeaders ([01] 4.6).
type SecurityHeadersConfig struct {
	// PublicURL is server.public_url; its host gives connect-src wss://<host>.
	PublicURL string
	// EmbedOrigins is http.embed.origins (frame-ancestors, Permissions-Policy).
	EmbedOrigins []string
	// CSP carries the csp.extra_* additions.
	CSP config.CSPConfig
	// ImgHosts are the built-in image sources (GIF media hosts, Gravatar).
	ImgHosts []string
	// FormActionHosts are extra form-action sources (the OIDC issuer origin).
	FormActionHosts []string
	// AnalyticsOrigin is the Umami origin (scheme://host[:port], stats.*): the one extra source of
	// script-src and connect-src. Empty (integration off) adds nothing.
	AnalyticsOrigin string
	// ErrorReportOrigin is the origin the web app's error reporter posts to (https://host[:port], the
	// observability.sentry.browser_dsn host): one extra source of connect-src and nothing else. Empty (the
	// reporter is off) adds nothing.
	ErrorReportOrigin string
	// TLS is true when the process terminates TLS itself (HSTS always).
	TLS bool
	// TrustedProxies is server.trusted_proxies: X-Forwarded-Proto=https is
	// believed (HSTS) only from these peers.
	TrustedProxies []string
}

// SecurityHeaders sets the response headers of [01] 4.6 on every response:
// Content-Security-Policy, Referrer-Policy, Permissions-Policy,
// X-Content-Type-Options, Cross-Origin-Opener-Policy and, over TLS only,
// Strict-Transport-Security. It sets them before calling the handler, so they
// also survive a Recover 500 and a handler may still override one. The
// X-Frame-Options header belongs to EmbedHeaders.
//
// Every source value (embed origins, csp.extra_*, hosts) is validated: a token
// containing whitespace, ';' or ',' would let configuration inject a directive
// and is an error. Extra sources are merged into the directive without duplicates.
func SecurityHeaders(cfg SecurityHeadersConfig) (func(http.Handler) http.Handler, error) {
	embed, err := NormalizeOrigins(cfg.EmbedOrigins)
	if err != nil {
		return nil, fmt.Errorf("security headers: embed: %w", err)
	}
	trusted, err := parseProxies(cfg.TrustedProxies)
	if err != nil {
		return nil, fmt.Errorf("security headers: %w", err)
	}
	wss, err := wsSource(cfg.PublicURL)
	if err != nil {
		return nil, fmt.Errorf("security headers: %w", err)
	}
	csp, err := buildCSP(cfg, embed, wss)
	if err != nil {
		return nil, fmt.Errorf("security headers: %w", err)
	}
	pp := buildPermissionsPolicy(embed, frameSources(cfg))
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			h := w.Header()
			h.Set("Content-Security-Policy", csp)
			h.Set("Referrer-Policy", "no-referrer")
			h.Set("Permissions-Policy", pp)
			h.Set("X-Content-Type-Options", "nosniff")
			h.Set("Cross-Origin-Opener-Policy", "same-origin-allow-popups")
			if cfg.TLS || r.TLS != nil || (strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")), "https") && fromTrusted(trusted, r)) {
				h.Set("Strict-Transport-Security", "max-age=63072000; includeSubDomains")
			}
			next.ServeHTTP(w, r)
		})
	}, nil
}

func fromTrusted(set proxySet, r *http.Request) bool {
	if len(set) == 0 {
		return false
	}
	a, ok := parsePeer(r.RemoteAddr)
	return ok && set.contains(a)
}

// wsSource derives the WebSocket connect-src source from the public URL; empty
// when no public URL is configured ('self' then covers same-origin).
// Deviation from [01] 4.6 (wss only): an http public URL yields ws://host, for
// development only; 'self' already covers the same origin.
func wsSource(publicURL string) (string, error) {
	if strings.TrimSpace(publicURL) == "" {
		return "", nil
	}
	u, err := url.Parse(strings.TrimSpace(publicURL))
	if err != nil || u.Hostname() == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", fmt.Errorf("public url is not an http(s) URL")
	}
	scheme := "wss"
	if u.Scheme == "http" {
		scheme = "ws"
	}
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if p := u.Port(); p != "" {
		host += ":" + p
	}
	src := scheme + "://" + host
	if err := checkSource(src); err != nil {
		return "", err
	}
	return src, nil
}

// checkSource refuses a CSP source token that could end the directive or add another.
func checkSource(s string) error {
	if s == "" {
		return fmt.Errorf("invalid CSP source")
	}
	for i := 0; i < len(s); i++ {
		if c := s[i]; c < 0x21 || c > 0x7e || c == ';' || c == ',' {
			return fmt.Errorf("invalid CSP source")
		}
	}
	return nil
}

// checkScriptExtra additionally refuses csp.extra_script_src entries that would
// widen script-src beyond the spec: wildcard, unsafe keywords, bare schemes.
func checkScriptExtra(s string) error {
	switch strings.ToLower(s) {
	case "*", "'unsafe-inline'", "'unsafe-eval'", "data:", "blob:", "http:", "https:":
		return fmt.Errorf("script source not allowed")
	}
	return nil
}

func buildCSP(cfg SecurityHeadersConfig, embed []string, wss string) (string, error) {
	type dir struct {
		name  string
		base  []string
		extra []string
	}
	connect := []string{"'self'"}
	if wss != "" {
		connect = append(connect, wss)
	}
	ancestors := []string{"'none'"}
	if len(embed) > 0 {
		ancestors = embed
	}
	formAction := []string{"'self'"}
	scriptSrc := []string{"'self'", "'wasm-unsafe-eval'"}
	if cfg.AnalyticsOrigin != "" { // Umami: its script and its /api/send beacon, nothing else
		if err := checkSource(cfg.AnalyticsOrigin); err != nil {
			return "", fmt.Errorf("analytics origin: %w", err)
		}
		if err := checkScriptExtra(cfg.AnalyticsOrigin); err != nil {
			return "", fmt.Errorf("analytics origin: %w", err)
		}
		scriptSrc = append(scriptSrc, cfg.AnalyticsOrigin)
		connect = append(connect, cfg.AnalyticsOrigin)
	}
	if cfg.ErrorReportOrigin != "" { // P6-T12: only the POST of the error envelope, no script
		if err := checkSource(cfg.ErrorReportOrigin); err != nil {
			return "", fmt.Errorf("error report origin: %w", err)
		}
		if host, ok := strings.CutPrefix(cfg.ErrorReportOrigin, "https://"); !ok || host == "" || strings.ContainsAny(host, "*/?#@") {
			return "", fmt.Errorf("error report origin: must be https://host[:port]")
		}
		connect = append(connect, cfg.ErrorReportOrigin)
	}
	dirs := []dir{
		{name: "default-src", base: []string{"'self'"}},
		{name: "script-src", base: scriptSrc, extra: cfg.CSP.ExtraScriptSrc},
		{name: "worker-src", base: []string{"'self'", "blob:"}},
		{name: "style-src", base: []string{"'self'", "'unsafe-inline'"}, extra: cfg.CSP.ExtraStyleSrc},
		{name: "img-src", base: append([]string{"'self'", "data:", "blob:"}, cfg.ImgHosts...), extra: cfg.CSP.ExtraImgSrc},
		{name: "media-src", base: []string{"'self'", "blob:", "https:"}, extra: cfg.CSP.ExtraMediaSrc},
		{name: "connect-src", base: connect, extra: cfg.CSP.ExtraConnectSrc},
		{name: "frame-src", base: frameSrcBase, extra: cfg.CSP.ExtraFrameSrc},
		{name: "font-src", base: []string{"'self'"}, extra: cfg.CSP.ExtraFontSrc},
		{name: "object-src", base: []string{"'none'"}},
		{name: "base-uri", base: []string{"'none'"}},
		{name: "form-action", base: append(formAction, cfg.FormActionHosts...)},
		{name: "frame-ancestors", base: ancestors},
	}
	parts := make([]string, 0, len(dirs))
	for _, d := range dirs {
		seen := map[string]struct{}{}
		isExtra := map[string]bool{}
		for _, e := range d.extra {
			isExtra[strings.TrimSpace(e)] = true
		}
		var toks []string
		for _, s := range append(append([]string{}, d.base...), d.extra...) {
			s = strings.TrimSpace(s)
			if err := checkSource(s); err != nil {
				return "", fmt.Errorf("%s: %w", d.name, err)
			}
			if d.name == "script-src" && isExtra[s] {
				if err := checkScriptExtra(s); err != nil {
					return "", fmt.Errorf("%s: %w", d.name, err)
				}
			}
			if _, dup := seen[s]; dup {
				continue
			}
			seen[s] = struct{}{}
			toks = append(toks, s)
		}
		parts = append(parts, d.name+" "+strings.Join(toks, " "))
	}
	return strings.Join(parts, "; "), nil
}

// frameSrcBase is the built-in frame-src: the privacy-enhanced YouTube player of the shared media player.
var frameSrcBase = []string{"https://www.youtube-nocookie.com"}

// frameSources is every source of the frame-src directive: the built-in one and csp.extra_frame_src.
func frameSources(cfg SecurityHeadersConfig) []string {
	return append(append([]string{}, frameSrcBase...), cfg.CSP.ExtraFrameSrc...)
}

// permissionsOrigin turns a CSP frame-src source into the origin a Permissions-Policy allowlist
// takes (scheme://host[:port], a leading "*." host wildcard allowed). Keywords, bare schemes, "*" and
// a port wildcard have no such form and yield false: the frame then simply does not get the feature.
// A path is dropped (a CSP path source and an origin cover the same frame).
func permissionsOrigin(src string) (string, bool) {
	src = strings.ToLower(strings.TrimSpace(src))
	if !strings.HasPrefix(src, "https://") && !strings.HasPrefix(src, "http://") {
		return "", false
	}
	if strings.ContainsAny(src, " \t\r\n;,'\"\\") {
		return "", false
	}
	u, err := url.Parse(src)
	if err != nil || u.User != nil || u.Hostname() == "" {
		return "", false
	}
	host := u.Hostname()
	if strings.Contains(host, "*") && (!strings.HasPrefix(host, "*.") || strings.Count(host, "*") != 1) {
		return "", false
	}
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	port := u.Port()
	if port == "*" {
		return "", false
	}
	if (u.Scheme == "http" && port == "80") || (u.Scheme == "https" && port == "443") {
		port = ""
	}
	if port != "" {
		host += ":" + port
	}
	return u.Scheme + "://" + host, true
}

// buildPermissionsPolicy builds the Permissions-Policy value. Every capability the shell uses itself
// or delegates to the embedding page lists self and the embed origins; fullscreen and autoplay also
// list the frame-src origins, because the shared player ([02] player.open) frames a third party that
// needs them (the iframe allow= attribute cannot grant what the header does not allow).
// Camera, microphone and display capture stay out of the reach of those frames.
func buildPermissionsPolicy(embed, frame []string) string {
	list := func(extra ...[]string) string {
		allowlist := "(self"
		seen := map[string]struct{}{}
		for _, set := range append([][]string{embed}, extra...) {
			for _, o := range set {
				if _, dup := seen[o]; dup {
					continue
				}
				seen[o] = struct{}{}
				allowlist += ` "` + o + `"`
			}
		}
		return allowlist + ")"
	}
	var frames []string
	for _, s := range frame {
		if o, ok := permissionsOrigin(s); ok {
			frames = append(frames, o)
		}
	}
	base := list()
	withFrames := list(frames)
	return strings.Join([]string{
		"camera=" + base, "microphone=" + base, "display-capture=" + base,
		"fullscreen=" + withFrames,
		"geolocation=(self)", "clipboard-write=" + base,
		"autoplay=" + base, // autoplay stays with the page and its embedders: the player iframe does not ask for it
	}, ", ")
}
