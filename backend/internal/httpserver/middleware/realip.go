package middleware

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

type (
	clientIPKey   struct{}
	degradedIPKey struct{}
)

// ClientIP returns the client address resolved by RealIP: the TCP peer, or the
// client behind trusted proxies. The address is always zone-less and unmapped
// (an IPv4-mapped IPv6 address comes back as IPv4), so that rate-limit buckets
// and allow-lists see one key per host. ok is false when RealIP did not run or
// the peer address could not be parsed (a unix socket).
//
// Rate limiting and the IP allow-list read the address here. Code outside this
// package (signaling) reads the same value as a string with logging.RemoteIP.
func ClientIP(ctx context.Context) (netip.Addr, bool) {
	a, ok := ctx.Value(clientIPKey{}).(netip.Addr)
	return a, ok
}

// ClientIPDegraded reports that the address ClientIP returns is a trusted proxy
// itself, not a client: the forwarding headers were missing, malformed or
// obfuscated, or every hop was a proxy. An address listed in
// server.trusted_proxies must never be treated as an admitted client: the IP
// allow-list refuses a degraded resolution, and rate limiting should not give
// all such requests one shared bucket without noticing.
func ClientIPDegraded(ctx context.Context) bool {
	d, _ := ctx.Value(degradedIPKey{}).(bool)
	return d
}

// RealIP resolves the client address and stores it in the context
// (ClientIP, logging.WithRemoteIP).
//
// X-Forwarded-For and Forwarded (RFC 7239) are believed only when the TCP peer
// (r.RemoteAddr) is in trusted, a list of IPs and CIDRs (server.trusted_proxies).
// From any other peer both headers are ignored, so a client cannot choose its
// own address. From a trusted peer the chain is read from the right: each entry
// that is itself a trusted proxy is skipped, and the first one that is not is
// the client. The leftmost entries are what the client sent and are never
// trusted past the first non-proxy hop. A malformed entry ends the walk; the
// address is then the last hop that was vouched for (never a guess from the
// left of the malformed entry).
//
// X-Forwarded-For wins when both headers are present, and repeated header lines
// are read as one comma-separated list in order. The proxy must therefore
// append to (or overwrite) X-Forwarded-For; one that only sets Forwarded must
// also drop any inbound X-Forwarded-For.
//
// r.RemoteAddr is left untouched: it stays the TCP peer. An empty or nil list
// trusts no one. An invalid entry is an error.
func RealIP(trusted []string) (func(http.Handler) http.Handler, error) {
	set, err := parseProxies(trusted)
	if err != nil {
		return nil, err
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if ip, ok := set.resolve(r.RemoteAddr, r.Header); ok {
				ctx := context.WithValue(r.Context(), clientIPKey{}, ip)
				ctx = context.WithValue(ctx, degradedIPKey{}, set.contains(ip))
				ctx = logging.WithRemoteIP(ctx, ip.String())
				r = r.WithContext(ctx)
			}
			next.ServeHTTP(w, r)
		})
	}, nil
}

// proxySet is the parsed server.trusted_proxies.
type proxySet []netip.Prefix

func parseProxies(entries []string) (proxySet, error) {
	set := make(proxySet, 0, len(entries))
	for i, e := range entries {
		e = strings.TrimSpace(e)
		var p netip.Prefix
		if pre, err := netip.ParsePrefix(e); err == nil {
			p = pre
		} else if a, err := netip.ParseAddr(e); err == nil {
			p = netip.PrefixFrom(a, a.BitLen())
		} else {
			return nil, fmt.Errorf("realip: trusted proxy #%d is not an IP address or CIDR", i)
		}
		a := p.Addr().WithZone("")
		bits := p.Bits()
		if a.Is4In6() { // ::ffff:10.0.0.0/104 is 10.0.0.0/8
			if bits < 96 {
				return nil, fmt.Errorf("realip: trusted proxy #%d: IPv4-mapped prefix shorter than /96", i)
			}
			a, bits = a.Unmap(), bits-96
		}
		set = append(set, netip.PrefixFrom(a, bits).Masked())
	}
	return set, nil
}

func (s proxySet) contains(a netip.Addr) bool {
	for _, p := range s {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

// normalize drops the zone (an interface name is local and attacker-chosen in
// a header: "1::1%a" and "1::1%b" must not be two clients) and unmaps
// IPv4-mapped IPv6.
func normalize(a netip.Addr) netip.Addr { return a.WithZone("").Unmap() }

// resolve applies the rules of RealIP to a peer address and request headers.
func (s proxySet) resolve(remoteAddr string, h http.Header) (netip.Addr, bool) {
	peer, ok := parsePeer(remoteAddr)
	if !ok {
		return netip.Addr{}, false
	}
	if len(s) == 0 || !s.contains(peer) {
		return peer, true
	}
	hops := forwardedFor(h)
	if hops == nil {
		hops = forwardedHeader(h)
	}
	current := peer
	for i := len(hops) - 1; i >= 0; i-- {
		a := hops[i]
		if !a.IsValid() {
			break // malformed or obfuscated: nothing to its left can be believed
		}
		current = a
		if !s.contains(a) {
			break
		}
	}
	return current, true
}

// parsePeer parses an http.Request.RemoteAddr ("ip:port", "[ip6%zone]:port",
// or a bare address).
func parsePeer(remoteAddr string) (netip.Addr, bool) {
	if ap, err := netip.ParseAddrPort(remoteAddr); err == nil {
		return normalize(ap.Addr()), true
	}
	if a, err := netip.ParseAddr(strings.TrimSpace(remoteAddr)); err == nil {
		return normalize(a), true
	}
	if host, _, err := net.SplitHostPort(remoteAddr); err == nil {
		if a, err := netip.ParseAddr(host); err == nil {
			return normalize(a), true
		}
	}
	return netip.Addr{}, false
}

// maxHops bounds the entries read from a forwarding header; a longer chain is
// not a proxy chain. Entries beyond the bound (the left side) are dropped.
const maxHops = 64

// forwardedFor reads X-Forwarded-For (all header lines, in order). An entry
// that is not an address is the zero Addr. nil means the header is absent.
func forwardedFor(h http.Header) []netip.Addr {
	lines := h.Values("X-Forwarded-For")
	if len(lines) == 0 {
		return nil
	}
	var hops []netip.Addr
	for _, line := range lines {
		for _, e := range strings.Split(line, ",") {
			hops = append(hops, parseNode(strings.TrimSpace(e)))
		}
	}
	if len(hops) > maxHops {
		hops = hops[len(hops)-maxHops:]
	}
	return hops
}

// parseNode parses one node of X-Forwarded-For or of a Forwarded "for"
// parameter: "ip", "ip:port", "[ip6]", "[ip6]:port", bare ip6, with an optional
// zone. Anything else (unknown, _obfuscated, empty) is the zero Addr.
func parseNode(s string) netip.Addr {
	if s == "" {
		return netip.Addr{}
	}
	if a, err := netip.ParseAddr(s); err == nil { // 1.2.3.4, 2001:db8::1, fe80::1%eth0
		return normalize(a)
	}
	if strings.HasPrefix(s, "[") {
		end := strings.IndexByte(s, ']')
		if end < 0 {
			return netip.Addr{}
		}
		if rest := s[end+1:]; rest != "" && !strings.HasPrefix(rest, ":") {
			return netip.Addr{}
		}
		if a, err := netip.ParseAddr(s[1:end]); err == nil {
			return normalize(a)
		}
		return netip.Addr{}
	}
	if host, _, err := net.SplitHostPort(s); err == nil { // 1.2.3.4:5678
		if a, err := netip.ParseAddr(host); err == nil {
			return normalize(a)
		}
	}
	return netip.Addr{}
}

// forwardedHeader reads the "for" parameter of every element of the Forwarded
// header (RFC 7239). An element without a usable "for" is the zero Addr.
func forwardedHeader(h http.Header) []netip.Addr {
	lines := h.Values("Forwarded")
	if len(lines) == 0 {
		return nil
	}
	var hops []netip.Addr
	for _, line := range lines {
		for _, el := range splitQuoted(line, ',') {
			hops = append(hops, forElement(el))
		}
	}
	if len(hops) > maxHops {
		hops = hops[len(hops)-maxHops:]
	}
	return hops
}

// forElement extracts the node of the "for" pair of one Forwarded element
// ("for=192.0.2.60;proto=http;by=203.0.113.43"). A repeated "for" is malformed.
func forElement(el string) netip.Addr {
	var node string
	seen := false
	for _, pair := range splitQuoted(el, ';') {
		k, v, ok := strings.Cut(pair, "=")
		if !ok || !strings.EqualFold(strings.TrimSpace(k), "for") {
			continue
		}
		if seen {
			return netip.Addr{}
		}
		seen = true
		node = unquote(strings.TrimSpace(v))
	}
	if !seen {
		return netip.Addr{}
	}
	return parseNode(node)
}

// splitQuoted splits s at sep, ignoring separators inside double quotes.
func splitQuoted(s string, sep byte) []string {
	var out []string
	start, inQuote := 0, false
	for i := 0; i < len(s); i++ {
		switch c := s[i]; {
		case c == '\\' && inQuote:
			i++ // quoted-pair
		case c == '"':
			inQuote = !inQuote
		case c == sep && !inQuote:
			out = append(out, strings.TrimSpace(s[start:i]))
			start = i + 1
		}
	}
	return append(out, strings.TrimSpace(s[start:]))
}

// unquote removes the surrounding quotes of a quoted-string and its quoted-pairs.
func unquote(v string) string {
	if len(v) < 2 || v[0] != '"' || v[len(v)-1] != '"' {
		return v
	}
	v = v[1 : len(v)-1]
	if !strings.Contains(v, `\`) {
		return v
	}
	var b strings.Builder
	for i := 0; i < len(v); i++ {
		if v[i] == '\\' && i+1 < len(v) {
			i++
		}
		b.WriteByte(v[i])
	}
	return b.String()
}
