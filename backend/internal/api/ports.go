package api

import (
	"net/netip"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
)

// Ports implemented outside this package: api must not import signaling or the
// Mattermost integration ([01] 2.5), so they arrive as small interfaces.

// TicketReservation is a reserved registry slot (an alias of an unnamed interface so
// that *signaling.TicketRegistry satisfies TicketMinter without importing it here).
type TicketReservation = interface {
	// Commit publishes the ticket for id and returns it with its expiry. It cannot
	// fail. The ticket is a secret: send it to the client, never log it.
	//
	//aedes:secret-result
	Commit(id auth.ConnectIdentity) (ticket string, exp time.Time)
	// Release frees the slot of a reservation that was not committed. Idempotent,
	// and a no-op after Commit.
	Release()
}

// TicketMinter issues connect tickets in two phases (implemented by
// *signaling.TicketRegistry), so that nothing that can fail runs after the join grant
// has been consumed.
type TicketMinter interface {
	// Reserve takes a slot bound to ip (when the registry binds tickets to the client
	// prefix). It fails with a *protocol.CodedError: server.busy when the registry is
	// full, auth.forbidden for an unusable client address; any other error is a 500.
	Reserve(ip netip.Addr) (TicketReservation, error)
}

// JoinGrantConsumer consumes the one-time Mattermost join grant (P2-T24,
// implemented by *JoinGrants).
type JoinGrantConsumer interface {
	// Consume verifies and burns the grant carried by the aedes_join_grant cookie
	// and returns the room it opens. ok is false for an unknown, expired or
	// already consumed grant.
	Consume(value string) (room string, ok bool)
}
