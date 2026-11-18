package turn

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// MinTTL is the shortest credential lifetime ever issued (config bounds it at 5 min;
// the clamp below keeps a hand-built TURNConfig honest too).
const MinTTL = 5 * time.Minute

// Source returns the current TURN configuration. Passing a function (typically
// `func() config.TURNConfig { return live.Config().TURN }`) makes the issuer follow hot reload.
type Source func() config.TURNConfig

// LiveSource adapts a hot-reloadable configuration holder.
func LiveSource(l *config.Live) Source { return func() config.TURNConfig { return l.Config().TURN } }

// Option configures an Issuer.
type Option func(*Issuer)

// WithOnIssued registers a callback run once per TURN credential minted
// (aedes_turn_credentials_issued_total). It must not block.
func WithOnIssued(f func()) Option { return func(i *Issuer) { i.onIssued = f } }

// Issuer builds ICE server lists with ephemeral credentials. It is safe for concurrent
// use and holds no state besides its configuration source.
type Issuer struct {
	src      Source
	onIssued func()
}

// NewIssuer returns an Issuer reading its settings from src on every call.
func NewIssuer(src Source, opts ...Option) *Issuer {
	i := &Issuer{src: src}
	for _, o := range opts {
		o(i)
	}
	return i
}

// Issue mints the list for peer with the configured TTL. expiresAt is the zero time
// when the list carries no credential (STUN only or empty): use ExpiresAtMillis.
//
// depguard forbids turn from importing room, and room.PeerID is a defined type, so
// *Issuer does not satisfy room.TurnIssuer by itself: cmd/server wraps it with a
// one-line adapter (Issue(p room.PeerID, now) -> Issuer.Issue(string(p), now)).
func (i *Issuer) Issue(peer string, now time.Time) ([]protocol.ICEServer, time.Time) {
	return i.IssueFor(peer, now, 0)
}

// IssueFor is Issue with an explicit identifier and an optional TTL cap: a ttl in
// (0, configured TTL) shortens the credential, anything else uses the configured TTL.
func (i *Issuer) IssueFor(id string, now time.Time, ttl time.Duration) ([]protocol.ICEServer, time.Time) {
	cfg, _ := i.Config(id, now, ttl)
	exp := time.Time{}
	if cfg.ExpiresAt != 0 {
		exp = time.UnixMilli(cfg.ExpiresAt)
	}
	return cfg.Servers, exp
}

// Config returns the wire ICEConfig for id (session.welcome, room.joined,
// session.ice_refresh and GET /api/v1/turn/credentials) and whether TURN credentials
// are part of it. The configuration is read once, so list, policy and the boolean
// always come from the same snapshot even across a hot reload.
func (i *Issuer) Config(id string, now time.Time, ttl time.Duration) (protocol.ICEConfig, bool) {
	c := i.src()
	cfg := protocol.ICEConfig{Servers: BuildServers(c, id, now, ttl), TransportPolicy: protocol.ICEPolicyAll}
	hasTURN := len(cleanURLs(c.TURNURLs, "turn", "turns")) > 0 && c.Secret.IsSet()
	if !hasTURN {
		return cfg, false
	}
	if c.ForceRelay {
		cfg.TransportPolicy = protocol.ICEPolicyRelay
	}
	cfg.ExpiresAt = now.Add(effectiveTTL(c, ttl)).UnixMilli()
	if i.onIssued != nil {
		i.onIssued()
	}
	return cfg, true
}

// ExpiresAtMillis converts an expiry to ICEConfig.ExpiresAt; the zero time maps to 0.
func ExpiresAtMillis(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.UnixMilli()
}

func effectiveTTL(c config.TURNConfig, ttl time.Duration) time.Duration {
	max := c.CredentialTTL.Std()
	if max < MinTTL {
		max = MinTTL
	}
	if ttl > 0 && ttl < max {
		return ttl // explicit shorter lifetimes (ttl query, icetest) are bounded by the caller
	}
	return max
}

// BuildServers turns the configuration into protocol ICE servers: one STUN-only entry
// (when stun_urls is set) and one TURN entry with the credential derived for id. Invalid
// URLs are dropped and each entry is capped at protocol.ICEServerURLsMax URLs, the list
// at protocol.ICEServersMax entries. Without TURN URLs and secret only STUN is returned
// (possibly an empty, non-nil list).
func BuildServers(c config.TURNConfig, id string, now time.Time, ttl time.Duration) []protocol.ICEServer {
	servers := make([]protocol.ICEServer, 0, 2)
	if urls := cleanURLs(c.StunURLs, "stun", "stuns"); len(urls) > 0 {
		servers = append(servers, protocol.ICEServer{URLs: urls})
	}
	if c.Secret.IsSet() {
		if urls := cleanURLs(c.TURNURLs, "turn", "turns"); len(urls) > 0 {
			user := Username(now.Add(effectiveTTL(c, ttl)), id)
			servers = append(servers, protocol.ICEServer{URLs: urls, Username: user, Credential: Password(c.Secret, user)})
		}
	}
	if len(servers) > protocol.ICEServersMax {
		servers = servers[:protocol.ICEServersMax]
	}
	return servers
}

// ValidateURLs checks the configured lists against the protocol limits and returns the
// first problem. It also rejects force_relay without usable TURN (no connection could
// ever be made); config.Load already refuses it, call this for hand-built settings. The messages never include the URL (it may embed a host the operator
// wants private).
func ValidateURLs(c config.TURNConfig) error {
	if c.ForceRelay && (len(cleanURLs(c.TURNURLs, "turn", "turns")) == 0 || !c.Secret.IsSet()) {
		return errors.New("turn.force_relay needs turn.turn_urls and turn.secret")
	}
	for _, l := range []struct {
		name    string
		urls    []string
		schemes []string
	}{{"stun_urls", c.StunURLs, []string{"stun", "stuns"}}, {"turn_urls", c.TURNURLs, []string{"turn", "turns"}}} {
		if len(l.urls) > protocol.ICEServerURLsMax {
			return fmt.Errorf("turn.%s: more than %d URLs", l.name, protocol.ICEServerURLsMax)
		}
		for i, u := range l.urls {
			if !validURL(u, l.schemes...) {
				return fmt.Errorf("turn.%s[%d]: invalid ICE server URL", l.name, i)
			}
		}
	}
	return nil
}

func cleanURLs(in []string, schemes ...string) []string {
	var out []string
	for _, u := range in {
		if validURL(u, schemes...) {
			out = append(out, u)
			if len(out) == protocol.ICEServerURLsMax {
				break
			}
		}
	}
	return out
}

func validURL(u string, schemes ...string) bool {
	if len(u) > protocol.ICEURLMaxLen {
		return false
	}
	scheme, rest, ok := strings.Cut(strings.ToLower(u), ":")
	if !ok || rest == "" {
		return false
	}
	for _, r := range u {
		if r < 0x21 || r > 0x7e {
			return false
		}
	}
	for _, s := range schemes {
		if scheme == s {
			return true
		}
	}
	return false
}
