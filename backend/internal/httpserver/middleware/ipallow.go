package middleware

import (
	"fmt"
	"net/http"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// IPAllow restricts every route (API, /ws before the handshake, static assets,
// /metrics) to the listed IPs and CIDRs (http.ip_allow). It must run right
// after RealIP. An empty list disables it. IPv4-mapped IPv6 addresses match
// their IPv4 entries (ClientIP is already unmapped; entries are too).
//
// It is a hard gate: a request is refused with 403 auth.forbidden when RealIP
// did not run, when the resolved address is not listed, and when
// ClientIPDegraded is true (the address is a trusted proxy that did not vouch
// for a client, so it must never count as an admitted client even if listed).
func IPAllow(entries []string) (func(http.Handler) http.Handler, error) {
	set := make(proxySet, 0, len(entries))
	for i, e := range entries {
		p, err := parseProxies([]string{e})
		if err != nil {
			return nil, fmt.Errorf("ipallow: entry #%d is not an IP address or CIDR", i)
		}
		set = append(set, p...)
	}
	return func(next http.Handler) http.Handler {
		if len(set) == 0 {
			return next
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ip, ok := ClientIP(r.Context())
			if !ok || ClientIPDegraded(r.Context()) || !set.contains(ip) {
				WriteError(w, r, http.StatusForbidden, protocol.CodeAuthForbidden, "access from this address is not allowed")
				return
			}
			next.ServeHTTP(w, r)
		})
	}, nil
}
