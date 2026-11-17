package protocol

import (
	"strings"
	"testing"
)

// Tests of the budgets of the server to client Specs (P2-T05 follow-up). Names start with
// TestRegistryS2C.

// TestRegistryS2CBudgetsAcceptTheLargestMessages: every server to client type accepts the
// largest message of the golden table (the valid-max fixtures, built from the limits of the
// payload) under TypeLimitsOf(S2C), the table that a receiver uses.
func TestRegistryS2CBudgetsAcceptTheLargestMessages(t *testing.T) {
	seen := map[MessageType]bool{}
	for _, fx := range goldenFixtures(t) {
		if fx.dir != S2C || !strings.HasPrefix(fx.name, "valid-max") {
			continue
		}
		seen[fx.typ] = true
		if _, err := DecodeEnvelopeFor(fx.frame, TypeLimitsOf(S2C)); err != nil {
			t.Errorf("%s/%s (%d bytes): %v", fx.typ, fx.name, len(fx.frame), err)
		}
	}
	for _, s := range Specs(S2C) {
		if !seen[s.Type] {
			t.Errorf("%s: no valid-max fixture", s.Type)
		}
	}
}

// TestRegistryS2CRelayCopyBudgetCoversTheOriginal: the copy of a relayed message has the budget
// of the original plus RelayCopyExtraMaxBytes and the same structural limits, so that whatever
// a client may send is deliverable; the types that only the server sends and that carry room
// state have the outbound budget of 02 section 1.5 and nothing is larger than it.
func TestRegistryS2CRelayCopyBudgetCoversTheOriginal(t *testing.T) {
	outbound := map[MessageType]bool{"session.welcome": true, "ack": true, "room.joined": true, "lobby.list": true,
		"wb.snapshot": true, "poll.list": true, "breakout.state": true, "ai.done": true}
	for _, s := range Specs(S2C) {
		got, lim := s.Limits()
		if got > OutboundEnvelopeMaxBytes {
			t.Errorf("%s: budget %d over the outbound limit", s.Type, got)
		}
		_, isRelay := Lookup(C2S, s.Type)
		isRelay = isRelay && !registryIndependentPair[s.Type]
		if !isRelay && !outbound[s.Type] && (got != DefaultMessageMaxBytes || lim != (DecodeLimits{MaxDepth: JSONDepthMax, MaxTokens: DefaultJSONTokensMax})) {
			t.Errorf("%s: a server only type that is not outbound must have the default budget, got %d %+v (a .big added by mistake?)", s.Type, got, lim)
		}
		if c, ok := Lookup(C2S, s.Type); ok && isRelay {
			want, wlim := c.Limits()
			if got != want+RelayCopyExtraMaxBytes || lim != wlim {
				t.Errorf("%s: copy budget %d %+v, original %d %+v + %d", s.Type, got, lim, want, wlim, RelayCopyExtraMaxBytes)
			}
			continue
		}
		if outbound[s.Type] != (got == OutboundEnvelopeMaxBytes && lim.MaxTokens == OutboundTokensMax) {
			t.Errorf("%s: budget %d %+v, outbound=%v", s.Type, got, lim, outbound[s.Type])
		}
	}
	// The copy of a 64 KiB message with the largest members that the server adds stays in budget.
	extra := len(`,"senderId":"`+gid(1)+`"`) + len(`,"version":9007199254740991,"authorId":"`+gid(1)+`","authorName":"`+strings.Repeat("a", WbAuthorNameMaxLen)+`"`) + len(`,"drawerId":"`+gid(1)+`"`)
	if extra > RelayCopyExtraMaxBytes {
		t.Errorf("the members the server adds are %d bytes, RelayCopyExtraMaxBytes is %d", extra, RelayCopyExtraMaxBytes)
	}
}

// TestRegistryS2CRoomStateAtItsLimits: the room-state messages whose size is a product of
// several limits fit the outbound budget at the sizes that one room can reach: twenty lobby
// entries with a 48 KiB avatar each (the largest list that fits 1 MiB), and a room.joined with
// eight peers with the largest avatar.
func TestRegistryS2CRoomStateAtItsLimits(t *testing.T) {
	avatar := goldenDataURL(AvatarDataURLMaxLen)
	entry := func(i int) string {
		return `{"peerId":"` + gid(10+i) + `","displayName":"Ada","avatar":"` + avatar + `","waitingSince":1794825600000,"authenticated":false}`
	}
	list := `{"entries":` + gList(gN(20, entry)...) + `}`
	frame := goldenFrame(S2C, "lobby.list", goldenRoom, "", list, false, false)
	if len(frame) > OutboundEnvelopeMaxBytes {
		t.Fatalf("twenty entries are %d bytes", len(frame))
	}
	if _, err := goldenDecode(S2C, []byte(frame)); err != nil {
		t.Errorf("lobby.list with twenty avatars: %v", err)
	}
	peer := func(i int) string {
		return strings.Replace(goldenPeerInfo(20+i), `"displayName":"Ada"`, `"displayName":"Ada","avatar":"`+avatar+`"`, 1)
	}
	joined := strings.Replace(goldenMinS2C["room.joined"], `"peers":[]`, `"peers":`+gList(gN(8, peer)...), 1)
	frame = goldenFrame(S2C, "room.joined", goldenRoom, "", joined, true, false)
	if _, err := goldenDecode(S2C, []byte(frame)); err != nil {
		t.Errorf("room.joined with eight avatars (%d bytes): %v", len(frame), err)
	}
	// One byte past the outbound budget is refused.
	over := goldenFrame(S2C, "lobby.list", goldenRoom, "", `{"entries":[],"pad":"`+strings.Repeat("a", OutboundEnvelopeMaxBytes)+`"}`, false, false)
	if _, err := DecodeEnvelopeFor([]byte(over), TypeLimitsOf(S2C)); CodeOf(err) != CodeProtocolTooLarge {
		t.Errorf("lobby.list over the outbound budget: %v", err)
	}
}
