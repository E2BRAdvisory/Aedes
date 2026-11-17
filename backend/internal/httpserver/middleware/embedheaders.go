package middleware

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
)

// NormalizeOrigins validates and canonicalises a list of web origins
// (scheme://host[:port], no path, query, userinfo or wildcard) as found in
// http.embed.origins and http.cors.origins. The scheme and host are lowercased,
// a default port is dropped, duplicates are removed (first wins). The result is
// safe to splice into a CSP or Permissions-Policy value: it contains no
// whitespace, ';', ',' or quote.
func NormalizeOrigins(in []string) ([]string, error) {
	out := make([]string, 0, len(in))
	seen := make(map[string]struct{}, len(in))
	for i, raw := range in {
		o, err := normalizeOrigin(raw)
		if err != nil {
			return nil, fmt.Errorf("origin #%d: %w", i, err)
		}
		if _, dup := seen[o]; dup {
			continue
		}
		seen[o] = struct{}{}
		out = append(out, o)
	}
	return out, nil
}

func normalizeOrigin(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || strings.ContainsAny(raw, " \t\r\n;,'\"*\\") {
		return "", fmt.Errorf("not a plain web origin")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" ||
		(u.Path != "" && u.Path != "/") || u.Hostname() == "" {
		return "", fmt.Errorf("not a plain web origin")
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("scheme must be http or https")
	}
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	if port != "" {
		host += ":" + port
	}
	return scheme + "://" + host, nil
}

// EmbedHeaders sets X-Frame-Options: DENY when no embed origins are configured.
// With embed origins the header is omitted and the CSP frame-ancestors
// directive (SecurityHeaders) governs, since X-Frame-Options cannot express an
// allow-list. Invalid origins are an error.
func EmbedHeaders(origins []string) (func(http.Handler) http.Handler, error) {
	norm, err := NormalizeOrigins(origins)
	if err != nil {
		return nil, fmt.Errorf("embed headers: %w", err)
	}
	return func(next http.Handler) http.Handler {
		if len(norm) > 0 {
			return next
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("X-Frame-Options", "DENY")
			next.ServeHTTP(w, r)
		})
	}, nil
}
