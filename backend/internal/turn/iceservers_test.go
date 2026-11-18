package turn

import (
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

func t15Cfg() config.TURNConfig {
	return config.TURNConfig{
		StunURLs:      []string{"stun:turn.example.com:3478"},
		TURNURLs:      []string{"turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:5349?transport=tcp"},
		Secret:        config.Secret(t15Secret),
		CredentialTTL: config.Duration(12 * time.Hour),
	}
}

func t15Source(c config.TURNConfig) Source { return func() config.TURNConfig { return c } }

func TestICEServers(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	peer := ("0193a1f2-7c1e-7b2a-9f00-1a2b3c4d5e6f")

	t.Run("full list and relay policy", func(t *testing.T) {
		c := t15Cfg()
		c.ForceRelay = true
		var issued atomic.Int32
		iss := NewIssuer(t15Source(c), WithOnIssued(func() { issued.Add(1) }))
		servers, exp := iss.Issue(peer, now)
		if len(servers) != 2 || len(servers[0].URLs) != 1 || len(servers[1].URLs) != 2 {
			t.Fatalf("servers = %+v", servers)
		}
		if servers[0].Username != "" || servers[0].Credential != "" {
			t.Fatal("STUN entry must carry no credential")
		}
		if !exp.Equal(now.Add(12 * time.Hour)) {
			t.Fatalf("exp = %v", exp)
		}
		cfg, _ := iss.Config(peer, now, 0)
		if cfg.TransportPolicy != protocol.ICEPolicyRelay {
			t.Fatalf("policy = %q", cfg.TransportPolicy)
		}
		if issued.Load() != 2 {
			t.Fatalf("issued counter = %d", issued.Load())
		}
	})
	t.Run("shorter ttl", func(t *testing.T) {
		iss := NewIssuer(t15Source(t15Cfg()))
		_, exp := iss.IssueFor("p", now, 10*time.Minute)
		if !exp.Equal(now.Add(10 * time.Minute)) {
			t.Fatalf("exp = %v", exp)
		}
		_, exp = iss.IssueFor("p", now, 48*time.Hour) // never longer than configured
		if !exp.Equal(now.Add(12 * time.Hour)) {
			t.Fatalf("exp = %v", exp)
		}
	})
	t.Run("no TURN means STUN only", func(t *testing.T) {
		c := t15Cfg()
		c.TURNURLs, c.Secret = nil, ""
		iss := NewIssuer(t15Source(c))
		cfg, _ := iss.Config("p", now, 0)
		if len(cfg.Servers) != 1 || cfg.Servers[0].Credential != "" || cfg.ExpiresAt != 0 || cfg.TransportPolicy != protocol.ICEPolicyAll {
			t.Fatalf("cfg = %+v", cfg)
		}
		if _, exp := iss.Issue(peer, now); !exp.IsZero() {
			t.Fatal("expiry must be zero without credentials")
		}
		c.StunURLs = nil
		cfg, _ = NewIssuer(t15Source(c)).Config("p", now, 0)
		if cfg.Servers == nil || len(cfg.Servers) != 0 {
			t.Fatalf("empty list must be non-nil: %#v", cfg.Servers)
		}
	})
	t.Run("force relay without TURN is ignored", func(t *testing.T) {
		c := t15Cfg()
		c.TURNURLs, c.ForceRelay = nil, true
		if cfg, _ := NewIssuer(t15Source(c)).Config("p", now, 0); cfg.TransportPolicy != protocol.ICEPolicyAll {
			t.Fatalf("policy = %q", cfg.TransportPolicy)
		}
		if err := ValidateURLs(c); err == nil {
			t.Fatal("ValidateURLs must reject force_relay without TURN")
		}
		c.TURNURLs = t15Cfg().TURNURLs
		c.Secret = ""
		if err := ValidateURLs(c); err == nil {
			t.Fatal("ValidateURLs must reject force_relay without a secret")
		}
	})
	t.Run("one snapshot per call", func(t *testing.T) {
		with, without := t15Cfg(), t15Cfg()
		with.ForceRelay = true
		without.TURNURLs, without.Secret = nil, ""
		reads := 0
		iss := NewIssuer(func() config.TURNConfig { // flips on every read
			reads++
			if reads%2 == 1 {
				return with
			}
			return without
		})
		for i := 0; i < 4; i++ {
			before := reads
			cfg, ok := iss.Config("p", now, 0)
			if reads-before != 1 {
				t.Fatalf("config read %d times", reads-before)
			}
			if ok != (cfg.TransportPolicy == protocol.ICEPolicyRelay) || ok != (cfg.ExpiresAt != 0) || ok != (len(cfg.Servers) == 2) {
				t.Fatalf("incoherent answer: ok=%v %+v", ok, cfg)
			}
		}
	})
	t.Run("secret without urls and urls without secret", func(t *testing.T) {
		c := t15Cfg()
		c.Secret = ""
		for _, s := range BuildServers(c, "p", now, 0) {
			if s.Credential != "" {
				t.Fatal("credential minted without a secret")
			}
			for _, u := range s.URLs {
				if strings.HasPrefix(u, "turn") {
					t.Fatalf("TURN URL without secret: %s", u)
				}
			}
		}
	})
	t.Run("limits and invalid URLs", func(t *testing.T) {
		c := t15Cfg()
		for i := 0; i < 40; i++ {
			c.TURNURLs = append(c.TURNURLs, fmt.Sprintf("turn:h%d.example.com", i))
		}
		c.StunURLs = []string{"http://x", "stun:", "stun:ok.example.com", "stun:" + strings.Repeat("a", 600), "stun:bad host", "TURN:wrongkind"}
		servers := BuildServers(c, "0193a1f2-7c1e-7b2a-9f00-1a2b3c4d5e6f", now, 0)
		if len(servers) != 2 || len(servers[0].URLs) != 1 || len(servers[1].URLs) != protocol.ICEServerURLsMax {
			t.Fatalf("servers = %+v", servers)
		}
		if err := ValidateURLs(c); err == nil {
			t.Fatal("ValidateURLs must reject")
		}
		if err := ValidateURLs(t15Cfg()); err != nil {
			t.Fatal(err)
		}
		cfg := protocol.ICEConfig{Servers: servers, TransportPolicy: protocol.ICEPolicyAll}
		if err := cfg.CheckInvariants(protocol.NewValidator()); err != nil {
			t.Fatalf("invariants: %v", err)
		}
	})
	t.Run("hot reload", func(t *testing.T) {
		var cur atomic.Pointer[config.TURNConfig]
		c1 := t15Cfg()
		cur.Store(&c1)
		iss := NewIssuer(func() config.TURNConfig { return *cur.Load() })
		ca, _ := iss.Config("p", now, 0)
		a := ca.Servers[1].Credential
		c2 := t15Cfg()
		c2.Secret = "another-turn-secret-0123456789abcdef012345"
		cur.Store(&c2)
		cb, _ := iss.Config("p", now, 0)
		if b := cb.Servers[1].Credential; a == b {
			t.Fatal("new secret not picked up")
		}
	})
}
