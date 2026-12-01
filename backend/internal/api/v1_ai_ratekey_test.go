package api

import (
	"net/netip"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// The key REST passes (auth.LimiterIPKey) and the raw address a WebSocket caller passes select the same ip: bucket
// of the shared limiter, for every address family (ai keeps its own copy of the reduction: this is the drift gate).
func TestAIRateIPKeyMatchesAuthLimiterIPKey(t *testing.T) {
	for _, s := range []string{"192.0.2.7", "::ffff:192.0.2.7", "2001:db8:1:2::1", "2001:db8:1:2:ffff::9", "fe80::1%eth0", "::1"} {
		t.Run(s, func(t *testing.T) {
			lim := ai.NewRateLimiter(ai.RateSettings{PerIP: config.Bucket{Rate: 0.6, Burst: 1}, PerRoom: config.Bucket{Rate: 600, Burst: 100}, PerPeer: config.Bucket{Rate: 600, Burst: 100}})
			addr := netip.MustParseAddr(s)
			if d := lim.Allow(ai.RateRequest{Capability: config.AICapChat, IP: auth.LimiterIPKey(addr), RoomID: "r", PeerID: "rest"}); !d.Allowed {
				t.Fatalf("first request refused: %+v", d)
			}
			if d := lim.Allow(ai.RateRequest{Capability: config.AICapChat, IP: addr.String(), RoomID: "r", PeerID: "ws"}); d.Allowed || d.Scope != ai.RateScopeIP {
				t.Fatalf("a raw WebSocket address must hit the bucket REST consumed: %+v", d)
			}
		})
	}
}
