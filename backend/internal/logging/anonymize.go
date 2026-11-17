package logging

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"log/slog"
	"net/netip"
	"strings"
)

// InvalidIP is what the redacting handler logs for an IP attribute that
// cannot be parsed while log.anonymize_ip is on: echoing the raw value would
// defeat the purpose.
const InvalidIP = "[invalid-ip]"

// AnonymizeIP truncates an IP address to its /24 (IPv4) or /48 (IPv6) network
// ([01] 4.7) and returns the network address without prefix length, e.g.
// "203.0.113.77" -> "203.0.113.0", "2001:db8:1:2::9" -> "2001:db8:1::".
//
// Accepted inputs: a bare address, "host:port" and "[v6]:port" (the port is
// dropped), an IPv6 zone ("fe80::1%eth0", dropped) and IPv4-mapped IPv6
// ("::ffff:203.0.113.77", treated as IPv4). Anything else yields ("", false).
func AnonymizeIP(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	addr, ok := parseIP(s)
	if !ok {
		return "", false
	}
	bits := 48
	if addr.Is4() {
		bits = 24
	}
	p, err := addr.Prefix(bits)
	if err != nil {
		return "", false
	}
	return p.Addr().String(), true
}

// parseIP accepts the shapes listed in AnonymizeIP and returns an unmapped,
// zone-less address.
func parseIP(s string) (netip.Addr, bool) {
	if a, err := netip.ParseAddr(s); err == nil {
		return a.WithZone("").Unmap(), true
	}
	if ap, err := netip.ParseAddrPort(s); err == nil {
		return ap.Addr().WithZone("").Unmap(), true
	}
	// "[::1]" and "[fe80::1%eth0]" without a port; net.SplitHostPort rejects them.
	if strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]") {
		if a, err := netip.ParseAddr(s[1 : len(s)-1]); err == nil {
			return a.WithZone("").Unmap(), true
		}
	}
	return netip.Addr{}, false
}

// hashedRoomIDLen is the number of hex characters of a hashed room id (64 bits).
const hashedRoomIDLen = 16

// HashRoomID returns a stable, non-reversible token for a room id: the first
// 16 hex characters of SHA-256(id) ([01] 6.2, log.hash_room_ids). It is
// unsalted on purpose so that the same room correlates across restarts and
// instances; a guessable slug can therefore be confirmed by dictionary, which
// is acceptable for the stated goal (keeping slugs out of casual log reads).
func HashRoomID(id string) string {
	sum := sha256.Sum256([]byte(id))
	return hex.EncodeToString(sum[:])[:hashedRoomIDLen]
}

// HashRoomIDWithKey is HashRoomID keyed: the first 16 hex characters of
// HMAC-SHA256(key, id). With a process key ([03] 3: room_hash) ids stay
// correlatable within the key's lifetime but cannot be confirmed by a
// dictionary of slugs. An empty key falls back to HashRoomID.
func HashRoomIDWithKey(key []byte, id string) string {
	if len(key) == 0 {
		return HashRoomID(id)
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(id)) // hash.Hash.Write never returns an error
	return hex.EncodeToString(mac.Sum(nil))[:hashedRoomIDLen]
}

// SecretKey is key material (the room-hash HMAC key). Every textual rendering
// of it is "[redacted]", so that logging a struct that holds one, with fmt, JSON
// or slog, never exposes the bytes; convert to []byte
// where the bytes are needed.
//
//aedes:secret
type SecretKey []byte

// String implements fmt.Stringer.
func (SecretKey) String() string { return Redacted }

// GoString implements fmt.GoStringer (%#v).
func (SecretKey) GoString() string { return `logging.SecretKey("` + Redacted + `")` }

// LogValue implements slog.LogValuer.
func (SecretKey) LogValue() slog.Value { return slog.StringValue(Redacted) }

// MarshalJSON implements json.Marshaler.
func (SecretKey) MarshalJSON() ([]byte, error) { return []byte(`"` + Redacted + `"`), nil }

// MarshalText implements encoding.TextMarshaler.
func (SecretKey) MarshalText() ([]byte, error) { return []byte(Redacted), nil }
