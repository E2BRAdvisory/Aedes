package ai

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/net/idna"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// SSRF guard of [03] 3.9: the URL policy applied to a BYOK base URL before any network I/O and the
// dialer that checks the address actually being connected to (so DNS rebinding and "public name,
// private address" fail). Redirects are never followed.
//
// Rejections wrap ErrURLRejected inside a *URLRejection carrying a stable Reason; the reason
// never contains the URL or a resolved address (an internal DNS oracle otherwise).

// Reasons of a URLRejection ([03] 3.9 details.reason).
const (
	RejectScheme         = "scheme"
	RejectUserinfo       = "userinfo"
	RejectPort           = "port"
	RejectPattern        = "pattern"
	RejectIPLiteral      = "ip_literal"
	RejectPrivateAddress = "private_address"
	RejectDNS            = "dns"
	RejectMalformed      = "malformed"
	RejectTooLong        = "too_long"
	RejectNetwork        = "network"
)

const (
	// MaxBYOKURLBytes and MaxBYOKPathBytes bound the base URL ([03] 3.9, 4.3).
	MaxBYOKURLBytes  = 2048
	MaxBYOKPathBytes = 512

	ssrfDialTimeout = 5 * time.Second
)

// URLRejection is the error of the URL policy and of the dial guard. It matches ErrURLRejected.
type URLRejection struct {
	Reason string
}

func (e *URLRejection) Error() string {
	return "ai: destination rejected by the URL policy: " + e.Reason
}

// Unwrap lets errors.Is(err, ErrURLRejected) hold.
func (e *URLRejection) Unwrap() error { return ErrURLRejected }

func reject(reason string) error { return &URLRejection{Reason: reason} }

// RejectionReason returns the Reason of a URLRejection in err's chain ("" when there is none).
func RejectionReason(err error) string {
	var r *URLRejection
	if errors.As(err, &r) {
		return r.Reason
	}
	return ""
}

// deniedPrefixes is the explicit list of [03] 3.9 (besides the net/netip classifiers).
var deniedPrefixes = func() []netip.Prefix {
	var out []netip.Prefix
	for _, s := range []string{
		"0.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "192.0.0.0/24", "192.0.2.0/24",
		"198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4", "255.255.255.255/32",
		"::/128", "::1/128", "fc00::/7", "fe80::/10", "2001:db8::/32", "100::/64",
		"100.100.100.200/32",
	} {
		out = append(out, netip.MustParsePrefix(s))
	}
	return out
}()

var (
	nat64Prefix = netip.MustParsePrefix("64:ff9b::/96")
	sixToFour   = netip.MustParsePrefix("2002::/16")
	nat64Local  = netip.MustParsePrefix("64:ff9b:1::/48")
	teredo      = netip.MustParsePrefix("2001::/32")
	siteLocal   = netip.MustParsePrefix("fec0::/10")
	v4Compat    = netip.MustParsePrefix("::/96")
)

// IsDeniedAddr reports whether a connection to a must be refused: unspecified, loopback,
// private, link-local, multicast, CGNAT, the reserved and metadata ranges, and IPv6 forms that
// embed such an IPv4 address (IPv4-mapped, NAT64 64:ff9b::/96, 6to4 2002::/16).
func IsDeniedAddr(a netip.Addr) bool {
	if !a.IsValid() {
		return true
	}
	a = a.WithZone("")
	if a.Is4In6() {
		a = a.Unmap()
	}
	if a.Is6() {
		b := a.As16()
		v4 := func(i int) netip.Addr { return netip.AddrFrom4([4]byte{b[i], b[i+1], b[i+2], b[i+3]}) }
		switch {
		case nat64Prefix.Contains(a): // RFC 6052
			if IsDeniedAddr(v4(12)) {
				return true
			}
		case nat64Local.Contains(a): // RFC 8215: local-use NAT64, never public
			return true
		case sixToFour.Contains(a):
			if IsDeniedAddr(v4(2)) {
				return true
			}
		case teredo.Contains(a), siteLocal.Contains(a):
			return true
		case v4Compat.Contains(a): // ::a.b.c.d (deprecated IPv4-compatible)
			return true
		}
		// ISATAP: ...:0:5efe:a.b.c.d or ...:200:5efe:a.b.c.d (interface id, bytes 8..11)
		if (b[8] == 0x00 || b[8] == 0x02) && b[9] == 0x00 && b[10] == 0x5e && b[11] == 0xfe && IsDeniedAddr(v4(12)) {
			return true
		}
	}
	if a.IsUnspecified() || a.IsLoopback() || a.IsPrivate() || a.IsLinkLocalUnicast() ||
		a.IsLinkLocalMulticast() || a.IsInterfaceLocalMulticast() || a.IsMulticast() {
		return true
	}
	for _, p := range deniedPrefixes {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

// alwaysDenied is what stays refused even when the operator turned private networks on
// (deny_private_networks: false): addresses that are never a service.
func alwaysDenied(a netip.Addr) bool {
	a = a.WithZone("")
	if a.Is4In6() {
		a = a.Unmap()
	}
	return !a.IsValid() || a.IsUnspecified() || a.IsMulticast() || (a.Is4() && a == netip.AddrFrom4([4]byte{255, 255, 255, 255}))
}

// URLPolicy validates BYOK base URLs. The zero value is not usable: build it with NewURLPolicy.
type URLPolicy struct {
	allowHTTP   bool
	denyPrivate bool
	ports       []int
	patterns    []urlPattern
}

// NewURLPolicy builds the policy from the BYOK config: https only (http with allow_http), the
// allowed ports ([443], plus 80 with allow_http) and the allowed_base_url_patterns. It fails
// on an invalid pattern.
func NewURLPolicy(c config.BYOKConfig) (*URLPolicy, error) {
	p := &URLPolicy{allowHTTP: c.AllowHTTP, denyPrivate: c.DenyPrivate()}
	p.ports = slices.Clone(c.AllowedPorts)
	if len(p.ports) == 0 {
		p.ports = []int{443}
	}
	if c.AllowHTTP && !slices.Contains(p.ports, 80) {
		p.ports = append(p.ports, 80)
	}
	for _, s := range c.AllowedBaseURLPatterns {
		pat, err := parseURLPattern(s)
		if err != nil {
			return nil, err
		}
		if pat.scheme == "http" && !c.AllowHTTP {
			return nil, errors.New("ai: byok pattern uses http but allow_http is off")
		}
		p.patterns = append(p.patterns, pat)
	}
	return p, nil
}

// Check applies the URL policy to raw and returns the normalized URL (lower-case ASCII host
// without trailing dot, default port dropped, no fragment). It performs no network I/O.
func (p *URLPolicy) Check(raw string) (*url.URL, error) {
	if len(raw) > MaxBYOKURLBytes {
		return nil, reject(RejectTooLong)
	}
	for _, r := range raw {
		if r < 0x21 || r == 0x7f { // controls and spaces: never in a valid base URL
			return nil, reject(RejectMalformed)
		}
	}
	u, err := url.Parse(raw)
	if err != nil || !u.IsAbs() || u.Opaque != "" {
		return nil, reject(RejectMalformed)
	}
	return p.checkURL(u)
}

func (p *URLPolicy) checkURL(in *url.URL) (*url.URL, error) {
	u := *in
	switch strings.ToLower(u.Scheme) {
	case "https":
		u.Scheme = "https"
	case "http":
		if !p.allowHTTP {
			return nil, reject(RejectScheme)
		}
		u.Scheme = "http"
	default:
		return nil, reject(RejectScheme)
	}
	if u.User != nil || strings.Contains(u.Host, "@") {
		return nil, reject(RejectUserinfo)
	}
	if u.Fragment != "" || u.RawFragment != "" || strings.Contains(in.String(), "#") {
		return nil, reject(RejectMalformed)
	}
	if u.RawQuery != "" || u.ForceQuery {
		return nil, reject(RejectMalformed) // BYOK base URLs carry no query (it could hold a key)
	}
	if len(u.EscapedPath()) > MaxBYOKPathBytes || len(u.Path) > MaxBYOKPathBytes {
		return nil, reject(RejectTooLong)
	}
	if strings.ContainsRune(u.Path, '\\') {
		return nil, reject(RejectMalformed)
	}
	for _, seg := range strings.Split(u.Path, "/") {
		if seg == ".." || seg == "." {
			return nil, reject(RejectMalformed)
		}
	}
	host, err := normalizeHost(u.Hostname())
	if err != nil {
		return nil, err
	}
	port := defaultPort(u.Scheme)
	if ps := u.Port(); ps != "" {
		n, perr := strconv.Atoi(ps)
		if perr != nil || n < 1 || n > 65535 {
			return nil, reject(RejectPort)
		}
		port = n
	} else if strings.HasSuffix(u.Host, ":") {
		return nil, reject(RejectMalformed)
	}
	if !slices.Contains(p.ports, port) {
		return nil, reject(RejectPort)
	}
	hostPart := host
	if strings.Contains(host, ":") {
		hostPart = "[" + host + "]"
	}
	if port == defaultPort(u.Scheme) {
		u.Host = hostPart
	} else {
		u.Host = hostPart + ":" + strconv.Itoa(port)
	}
	u.Path = strings.TrimSuffix(u.Path, "/")
	u.RawPath = ""
	u.ForceQuery = false
	if a, aerr := netip.ParseAddr(host); aerr == nil {
		// An IP literal is judged now; the dial guard repeats the check on the connected address.
		if (p.denyPrivate && IsDeniedAddr(a)) || alwaysDenied(a) {
			return nil, reject(RejectIPLiteral)
		}
	}
	if len(p.patterns) > 0 {
		ok := false
		for _, pat := range p.patterns {
			if pat.match(u.Scheme, host, port, u.Path) {
				ok = true
				break
			}
		}
		if !ok {
			return nil, reject(RejectPattern)
		}
	}
	return &u, nil
}

func defaultPort(scheme string) int {
	if scheme == "http" {
		return 80
	}
	return 443
}

var idnaProfile = idna.New(idna.MapForLookup(), idna.BidiRule(), idna.StrictDomainName(false), idna.VerifyDNSLength(true))

// normalizeHost returns the lower-case ASCII (punycode) host without trailing dot. IP literals
// must be in canonical netip form; anything numeric-looking that netip rejects (127.1,
// 0x7f000001, 2130706433, 0177.0.0.1) and zone IDs are refused.
func normalizeHost(h string) (string, error) {
	if h == "" {
		return "", reject(RejectMalformed)
	}
	if strings.ContainsAny(h, "%") {
		return "", reject(RejectIPLiteral)
	}
	if strings.Contains(h, ":") { // IPv6 literal
		a, err := netip.ParseAddr(h)
		if err != nil || !a.Is6() {
			return "", reject(RejectIPLiteral)
		}
		return a.String(), nil
	}
	if strings.HasSuffix(h, ".") {
		h = strings.TrimSuffix(h, ".")
		if h == "" || strings.HasSuffix(h, ".") {
			return "", reject(RejectMalformed)
		}
	}
	ascii, err := idnaProfile.ToASCII(h)
	if err != nil || ascii == "" {
		return "", reject(RejectMalformed)
	}
	ascii = strings.ToLower(ascii)
	if again, err := idnaProfile.ToASCII(ascii); err != nil || strings.ToLower(again) != ascii {
		return "", reject(RejectMalformed) // an xn-- label that is not valid punycode
	}
	if a, perr := netip.ParseAddr(ascii); perr == nil {
		return a.String(), nil // dotted-quad IPv4 literal in canonical form
	}
	// WHATWG/inet_aton rule: a host whose last label is numeric (or 0x…) is an IPv4 in some
	// non-canonical form; refuse it instead of letting a resolver interpret it.
	labels := strings.Split(ascii, ".")
	last := labels[len(labels)-1]
	if last != "" && (isDigits(last) || strings.HasPrefix(last, "0x")) {
		return "", reject(RejectIPLiteral)
	}
	if len(ascii) > 253 {
		return "", reject(RejectMalformed)
	}
	for _, l := range labels {
		if !validDNSLabel(l) {
			return "", reject(RejectMalformed)
		}
	}
	return ascii, nil
}

// validDNSLabel accepts only [a-z0-9-] labels (1..63, no leading or trailing "-"): the IDNA
// mapping can turn full-width delimiters into "/", ":", "@" or "\\", which must never pass.
func validDNSLabel(l string) bool {
	if l == "" || len(l) > 63 || l[0] == '-' || l[len(l)-1] == '-' {
		return false
	}
	for i := 0; i < len(l); i++ {
		c := l[i]
		if (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '-' {
			return false
		}
	}
	return true
}

func isDigits(s string) bool {
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return s != ""
}

// urlPattern is a parsed allowed_base_url_patterns entry: scheme://host[:port][/path]. In the
// host "*" matches exactly one label; a path ending in "/**" (or equal to "**") matches any
// suffix.
type urlPattern struct {
	scheme string
	labels []string
	port   int
	path   string
	prefix bool
}

func parseURLPattern(s string) (urlPattern, error) {
	var p urlPattern
	bad := errors.New("ai: byok pattern is not scheme://host[:port][/path]")
	scheme, rest, ok := strings.Cut(s, "://")
	if !ok || (scheme != "https" && scheme != "http") || rest == "" {
		return p, bad
	}
	p.scheme = scheme
	hostport, path, _ := strings.Cut(rest, "/")
	host := hostport
	p.port = defaultPort(scheme)
	if h, ps, found := strings.Cut(hostport, ":"); found {
		n, err := strconv.Atoi(ps)
		if err != nil || n < 1 || n > 65535 {
			return p, bad
		}
		host, p.port = h, n
	}
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if host == "" || strings.ContainsAny(host, "@?#[]") {
		return p, bad
	}
	p.labels = strings.Split(host, ".")
	for _, l := range p.labels {
		if l == "" || (strings.Contains(l, "*") && l != "*") {
			return p, bad
		}
	}
	path = "/" + path
	switch {
	case path == "/**":
		p.prefix, p.path = true, ""
	case strings.HasSuffix(path, "/**"):
		p.prefix, p.path = true, strings.TrimSuffix(strings.TrimSuffix(path, "/**"), "/")
	case strings.Contains(path, "*"):
		return p, bad
	default:
		p.path = strings.TrimSuffix(path, "/")
	}
	return p, nil
}

func (p urlPattern) match(scheme, host string, port int, path string) bool {
	if scheme != p.scheme || port != p.port {
		return false
	}
	labels := strings.Split(host, ".")
	if len(labels) != len(p.labels) {
		return false
	}
	for i, l := range p.labels {
		if l != "*" && l != labels[i] {
			return false
		}
	}
	if p.prefix {
		return path == p.path || strings.HasPrefix(path, p.path+"/")
	}
	return path == p.path
}

// Resolver is the part of net.Resolver the guard uses; tests inject a fake.
type Resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// Guard is the SSRF dial/redirect guard. Build it with NewGuard.
type Guard struct {
	resolver Resolver
	// denyPrivate is consulted at every dial, so a hot reload takes effect without a new Guard.
	denyPrivate func() bool

	// blocked is told the Reason of every destination the guard refuses at a dial (nil counts nothing).
	blocked func(reason string)

	// Test-only seams (unexported: no config or request can set them).
	allowAddr func(netip.Addr) bool                                             // admits an address the deny list refuses
	dial      func(ctx context.Context, network, addr string) (net.Conn, error) // replaces the socket dial
}

// NewGuard builds a guard. denyPrivate (nil = always true) is read at each dial; resolver nil
// means net.DefaultResolver. Redirects are never followed (a 3xx is ai.upstream_redirect).
func NewGuard(denyPrivate func() bool, resolver Resolver) *Guard {
	if denyPrivate == nil {
		denyPrivate = func() bool { return true }
	}
	if resolver == nil {
		resolver = net.DefaultResolver
	}
	return &Guard{resolver: resolver, denyPrivate: denyPrivate}
}

func (g *Guard) denied(a netip.Addr) bool {
	if g.allowAddr != nil && g.allowAddr(a) {
		return false
	}
	if !g.denyPrivate() {
		return alwaysDenied(a)
	}
	return IsDeniedAddr(a)
}

// control is the net.Dialer ControlContext: a last check on the socket address actually used.
func (g *Guard) control(_ context.Context, network, address string, _ syscall.RawConn) error {
	if network != "tcp4" && network != "tcp6" {
		return reject(RejectNetwork)
	}
	ap, err := netip.ParseAddrPort(address)
	if err != nil {
		return reject(RejectNetwork)
	}
	if g.denied(ap.Addr()) {
		return reject(RejectPrivateAddress)
	}
	return nil
}

// resolve returns the addresses of host (an IP literal resolves to itself) and refuses the
// whole set when any of them is denied: a name that also answers with an internal address is
// not trusted for the others.
func (g *Guard) resolve(ctx context.Context, host string) ([]netip.Addr, error) {
	host = strings.TrimSuffix(host, ".")
	var addrs []netip.Addr
	if a, err := netip.ParseAddr(host); err == nil {
		addrs = []netip.Addr{a}
	} else {
		var lerr error
		addrs, lerr = g.resolver.LookupNetIP(ctx, "ip", host)
		if lerr != nil {
			var dnsErr *net.DNSError
			if errors.As(lerr, &dnsErr) {
				return nil, fmt.Errorf("ai: resolve byok host: %w", lerr)
			}
			return nil, reject(RejectDNS)
		}
		if len(addrs) == 0 {
			return nil, reject(RejectDNS)
		}
	}
	for _, a := range addrs {
		if g.denied(a) {
			return nil, reject(RejectPrivateAddress)
		}
	}
	return addrs, nil
}

// DialContext resolves the host once, checks every answer, and connects to the vetted IP
// itself (never to the name): there is no second resolution to rebind.
func (g *Guard) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	c, err := g.dialContext(ctx, network, addr)
	if err != nil && g.blocked != nil {
		if reason := RejectionReason(err); reason != "" {
			g.blocked(reason)
		}
	}
	return c, err
}

func (g *Guard) dialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	switch network {
	case "tcp", "tcp4", "tcp6":
	default:
		return nil, reject(RejectNetwork)
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, reject(RejectNetwork)
	}
	addrs, err := g.resolve(ctx, host)
	if err != nil {
		return nil, err
	}
	dial := g.dial
	if dial == nil {
		d := &net.Dialer{Timeout: ssrfDialTimeout, KeepAlive: 30 * time.Second, ControlContext: g.control}
		dial = d.DialContext
	}
	var last error
	for _, a := range addrs {
		c, derr := dial(ctx, network, net.JoinHostPort(a.String(), port))
		if derr == nil {
			return c, nil
		}
		last = derr
		if ctx.Err() != nil || errors.Is(derr, ErrURLRejected) {
			break
		}
	}
	return nil, last
}

// Transport returns the BYOK transport: the guarded dialer, no environment proxy, and the
// timeouts of NewTransport.
func (g *Guard) Transport(responseHeaderTimeout time.Duration) *http.Transport {
	return NewTransport(TransportOptions{
		ResponseHeaderTimeout: responseHeaderTimeout,
		DialContext:           g.DialContext,
		EnvProxy:              false,
	})
}
