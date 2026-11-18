package webhook

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// SSRF guard for the webhook URL. The URL is operator configuration, but it is still an
// outbound request issued by a server that sits next to internal services, so it is checked
// the way [03] 3.9 checks BYOK URLs: scheme and shape before any I/O, and the address that is
// actually connected to after DNS resolution, on every attempt (no keep-alive: each attempt
// resolves and vets again, so a name that starts answering with an internal address is
// refused). Redirects are never followed.
//
// internal/ai holds the original (ai.Guard, ai.IsDeniedAddr), but [01] 2.5 does not let
// webhook import ai, so this is a deliberately small local copy of the address policy. It
// does not need the BYOK URL patterns, ports or IDNA handling: the URL comes from
// config.yaml and is validated by config.Validate. Keep the deny list in sync with
// ai.IsDeniedAddr.

// ErrDestinationRejected is wrapped by every rejection of the guard.
var ErrDestinationRejected = errors.New("webhook: destination rejected by the SSRF policy")

// Rejection reasons (stable, never contain the URL or an address).
const (
	rejectScheme   = "scheme"
	rejectUserinfo = "userinfo"
	rejectMalform  = "malformed"
	rejectAddress  = "private_address"
	rejectDNS      = "dns"
	rejectNetwork  = "network"
)

type rejection struct{ reason string }

func (e *rejection) Error() string { return "webhook: destination rejected: " + e.reason }
func (e *rejection) Unwrap() error { return ErrDestinationRejected }

func reject(reason string) error { return &rejection{reason: reason} }

var deniedPrefixes = func() []netip.Prefix {
	var out []netip.Prefix
	for _, s := range []string{
		"0.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "192.0.0.0/24", "192.0.2.0/24",
		"198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4", "255.255.255.255/32",
		"::/128", "::1/128", "fc00::/7", "fe80::/10", "2001:db8::/32", "100::/64",
		"100.100.100.200/32", "192.0.0.192/32", "fd00:ec2::254/128",
	} {
		out = append(out, netip.MustParsePrefix(s))
	}
	return out
}()

var (
	nat64Prefix = netip.MustParsePrefix("64:ff9b::/96")
	nat64Local  = netip.MustParsePrefix("64:ff9b:1::/48")
	sixToFour   = netip.MustParsePrefix("2002::/16")
	teredo      = netip.MustParsePrefix("2001::/32")
	siteLocal   = netip.MustParsePrefix("fec0::/10")
	v4Compat    = netip.MustParsePrefix("::/96")
	linkLocal4  = netip.MustParsePrefix("169.254.0.0/16")
	metadataV4b = netip.MustParseAddr("192.0.0.192")
	metadataV6  = netip.MustParseAddr("fd00:ec2::254")
)

func unmap(a netip.Addr) netip.Addr {
	a = a.WithZone("")
	if a.Is4In6() {
		a = a.Unmap()
	}
	return a
}

// isDeniedAddr: loopback, private, link-local, multicast, CGNAT, reserved, metadata and the
// IPv6 forms that embed such an IPv4 address.
func isDeniedAddr(a netip.Addr) bool {
	if !a.IsValid() {
		return true
	}
	a = unmap(a)
	if a.Is6() {
		b := a.As16()
		v4 := func(i int) netip.Addr { return netip.AddrFrom4([4]byte{b[i], b[i+1], b[i+2], b[i+3]}) }
		switch {
		case nat64Prefix.Contains(a):
			if isDeniedAddr(v4(12)) {
				return true
			}
		case nat64Local.Contains(a), teredo.Contains(a), siteLocal.Contains(a), v4Compat.Contains(a):
			return true
		case sixToFour.Contains(a):
			if isDeniedAddr(v4(2)) {
				return true
			}
		}
		if (b[8] == 0x00 || b[8] == 0x02) && b[9] == 0x00 && b[10] == 0x5e && b[11] == 0xfe && isDeniedAddr(v4(12)) {
			return true // ISATAP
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

// IsDeniedAddr reports whether a connection to a is refused when private networks are denied.
// It is exported read-only so that a test in cmd/server can keep it aligned with ai.IsDeniedAddr
// (webhook cannot import ai).
func IsDeniedAddr(a netip.Addr) bool { return isDeniedAddr(a) }

// alwaysDenied stays refused even when the operator allows private networks
// (webhook.allow_private_networks): addresses that are never a receiver, and the
// link-local range that holds the cloud metadata service.
func alwaysDenied(a netip.Addr) bool {
	if !a.IsValid() {
		return true
	}
	a = unmap(a)
	if a.Is6() {
		// IPv4 embedded in NAT64, 6to4, IPv4-compatible and Teredo (obfuscated client) forms.
		b := a.As16()
		var emb netip.Addr
		switch {
		case nat64Prefix.Contains(a), v4Compat.Contains(a):
			emb = netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]})
		case sixToFour.Contains(a):
			emb = netip.AddrFrom4([4]byte{b[2], b[3], b[4], b[5]})
		case teredo.Contains(a):
			emb = netip.AddrFrom4([4]byte{^b[12], ^b[13], ^b[14], ^b[15]})
		}
		if emb.IsValid() && alwaysDenied(emb) {
			return true
		}
		if a == metadataV6 {
			return true
		}
	}
	return a.IsUnspecified() || a.IsMulticast() || a.IsLinkLocalUnicast() || linkLocal4.Contains(a) ||
		a == netip.AddrFrom4([4]byte{255, 255, 255, 255}) || a == netip.AddrFrom4([4]byte{100, 100, 100, 200}) ||
		a == metadataV4b
}

// resolver is the part of net.Resolver the guard uses; tests inject a fake.
type resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// guard vets URLs and dials only addresses that passed the policy.
type guard struct {
	resolver     resolver
	allowPrivate bool

	// test seams
	dial func(ctx context.Context, network, addr string) (net.Conn, error)
}

func (g *guard) denied(a netip.Addr) bool {
	if g.allowPrivate {
		return alwaysDenied(a)
	}
	return isDeniedAddr(a)
}

// checkURL applies the shape rules and judges an IP-literal host. No network I/O.
func (g *guard) checkURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || !u.IsAbs() || u.Opaque != "" || u.Host == "" {
		return nil, reject(rejectMalform)
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
	default:
		return nil, reject(rejectScheme)
	}
	if u.User != nil || strings.Contains(u.Host, "@") {
		return nil, reject(rejectUserinfo)
	}
	if ps := u.Port(); ps != "" {
		if n, perr := strconv.Atoi(ps); perr != nil || n < 1 || n > 65535 {
			return nil, reject(rejectMalform)
		}
	}
	if a, aerr := netip.ParseAddr(u.Hostname()); aerr == nil && g.denied(a) {
		return nil, reject(rejectAddress)
	}
	return u, nil
}

// resolve returns the addresses of host and refuses the whole set when any is denied.
func (g *guard) resolve(ctx context.Context, host string) ([]netip.Addr, error) {
	host = strings.TrimSuffix(host, ".")
	var addrs []netip.Addr
	if a, err := netip.ParseAddr(host); err == nil {
		addrs = []netip.Addr{a}
	} else {
		var lerr error
		addrs, lerr = g.resolver.LookupNetIP(ctx, "ip", host)
		if lerr != nil || len(addrs) == 0 {
			var dnsErr *net.DNSError
			if lerr != nil && errors.As(lerr, &dnsErr) {
				return nil, fmt.Errorf("webhook: resolve host: %w", lerr) // transient: retried
			}
			return nil, reject(rejectDNS)
		}
	}
	for _, a := range addrs {
		if g.denied(a) {
			return nil, reject(rejectAddress)
		}
	}
	return addrs, nil
}

func (g *guard) control(_ context.Context, network, address string, _ syscall.RawConn) error {
	if network != "tcp4" && network != "tcp6" {
		return reject(rejectNetwork)
	}
	ap, err := netip.ParseAddrPort(address)
	if err != nil || g.denied(ap.Addr()) {
		return reject(rejectAddress)
	}
	return nil
}

// DialContext resolves once, checks every answer and connects to the vetted IP itself, so
// there is no second resolution to rebind.
func (g *guard) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	switch network {
	case "tcp", "tcp4", "tcp6":
	default:
		return nil, reject(rejectNetwork)
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, reject(rejectNetwork)
	}
	addrs, err := g.resolve(ctx, host)
	if err != nil {
		return nil, err
	}
	dial := g.dial
	if dial == nil {
		d := &net.Dialer{Timeout: 5 * time.Second, ControlContext: g.control}
		dial = d.DialContext
	}
	var last error
	for _, a := range addrs {
		c, derr := dial(ctx, network, net.JoinHostPort(a.String(), port))
		if derr == nil {
			return c, nil
		}
		last = derr
		if ctx.Err() != nil || errors.Is(derr, ErrDestinationRejected) {
			break
		}
	}
	return nil, last
}
