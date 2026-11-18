package signaling

import (
	"net/http"
	"net/url"
	"strings"
)

// originEntry is one allowed origin: an exact scheme and a host[:port] that may start
// with "*." (any non-empty subdomain prefix), default ports removed.
type originEntry struct {
	scheme string
	host   string
}

// originPolicy is the single allow-list of 02 section 1.2: the origin of
// server.public_url, http.embed.origins and signaling.allowed_origins. http.cors.origins
// is deliberately not an input (it governs REST CORS only).
type originPolicy struct {
	entries      []originEntry
	allowMissing bool
}

// newOriginPolicy builds the policy; entries that do not parse are returned in
// rejected (and are not part of the policy: an unusable entry narrows it, never widens).
func newOriginPolicy(publicURL string, embed, extra []string, allowMissing bool) (p originPolicy, rejected []string) {
	p.allowMissing = allowMissing
	add := func(s string, fromURL bool) {
		if s == "" {
			return
		}
		e, ok := parseOriginEntry(s, fromURL)
		if !ok {
			rejected = append(rejected, s)
			return
		}
		p.entries = append(p.entries, e)
	}
	add(publicURL, true)
	for _, s := range embed {
		add(s, false)
	}
	for _, s := range extra {
		add(s, false)
	}
	return p, rejected
}

// normalizeHost lowercases host and drops the default port of scheme.
func normalizeHost(scheme, host string) string {
	host = strings.ToLower(host)
	switch {
	case scheme == "http" && strings.HasSuffix(host, ":80"):
		host = strings.TrimSuffix(host, ":80")
	case scheme == "https" && strings.HasSuffix(host, ":443"):
		host = strings.TrimSuffix(host, ":443")
	}
	return host
}

// parseOriginEntry parses "scheme://host[:port]". With fromURL (server.public_url) a
// path is tolerated and dropped; otherwise it must be a bare origin. Wildcards are
// accepted only as a leading "*." of the host.
func parseOriginEntry(s string, fromURL bool) (originEntry, bool) {
	u, err := url.Parse(strings.TrimSpace(s))
	if err != nil || u.Opaque != "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Host == "" {
		return originEntry{}, false
	}
	if !fromURL && u.Path != "" && u.Path != "/" {
		return originEntry{}, false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return originEntry{}, false
	}
	host := normalizeHost(scheme, u.Host)
	if strings.Contains(host, "*") && (!strings.HasPrefix(host, "*.") || strings.Contains(host[1:], "*")) {
		return originEntry{}, false
	}
	return originEntry{scheme: scheme, host: host}, true
}

// parseOriginHeader parses an Origin header value: scheme://host[:port] and nothing
// else. "null" and anything else that is not a tuple origin fail.
func parseOriginHeader(v string) (originEntry, bool) {
	u, err := url.Parse(v)
	if err != nil || u.Opaque != "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || u.Host == "" {
		return originEntry{}, false
	}
	scheme := strings.ToLower(u.Scheme)
	if (scheme != "http" && scheme != "https") || strings.Contains(u.Host, "*") {
		return originEntry{}, false
	}
	return originEntry{scheme: scheme, host: normalizeHost(scheme, u.Host)}, true
}

// allows decides one request. A missing Origin is allowed only with allow_missing_origin;
// several Origin headers, an empty or "null" value and any malformed value are refused.
func (p originPolicy) allows(h http.Header) bool {
	vals := h.Values("Origin")
	switch len(vals) {
	case 0:
		return p.allowMissing
	case 1:
	default:
		return false
	}
	o, ok := parseOriginHeader(vals[0])
	if !ok {
		return false
	}
	for _, e := range p.entries {
		if e.scheme != o.scheme {
			continue
		}
		if e.host == o.host {
			return true
		}
		if suffix, ok := strings.CutPrefix(e.host, "*"); ok && strings.HasPrefix(suffix, ".") && len(o.host) > len(suffix) && strings.HasSuffix(o.host, suffix) {
			return true // any non-empty prefix; a different port does not share the suffix
		}
	}
	return false
}
