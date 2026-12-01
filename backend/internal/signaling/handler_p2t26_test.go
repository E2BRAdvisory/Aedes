package signaling

import (
	"context"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// P2-T26: Options.OnTicketAccepted runs for a valid ticket only, with the client address, before the handshake.
func TestHandlerOnTicketAcceptedRunsOnlyForValidTickets(t *testing.T) {
	var calls atomic.Int32
	var last atomic.Value
	e := newT07(t, func(o *Options) {
		o.OnTicketAccepted = func(ip netip.Addr) { calls.Add(1); last.Store(ip) }
	})
	// a ticket that was never minted: the connection is closed 4001 and the hook is not called
	c, _, err := e.dial(t07Dial{query: "t=" + "x" + e.ticket("127.0.0.1")})
	if err != nil {
		t.Fatal(err)
	}
	if code := t07Close(c); code != int(protocol.CloseAuthFailed) {
		t.Fatalf("close %d, want 4001", code)
	}
	if calls.Load() != 0 {
		t.Fatal("OnTicketAccepted ran for a refused ticket")
	}
	// a valid ticket: the hook gets the address the handler resolved
	c = e.connect()
	e.handshake(c)
	if calls.Load() != 1 || last.Load().(netip.Addr) != netip.MustParseAddr("127.0.0.1") {
		t.Fatalf("calls=%d last=%v", calls.Load(), last.Load())
	}
}

// The flush wait of Shutdown is for the connections that could be told: when the hubs have closed every peer already (the
// order of cmd/server), nobody is left to tell and Shutdown does not wait for the fake clock, which never advances here.
func TestHandlerShutdownDoesNotWaitWhenNobodyCouldBeTold(t *testing.T) {
	e := newT07(t)
	c := e.connect()
	e.handshake(c)
	e.h.mu.Lock()
	for sc := range e.h.conns {
		sc.Close(protocol.CloseServerShutdown, "server_shutdown") // what a hub does to a member before the handler's turn
	}
	e.h.mu.Unlock()
	done := make(chan error, 1)
	go func() { done <- e.h.Shutdown(context.Background()) }()
	go t07Close(c) // the client completes the close handshake
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("Shutdown waited for the flush interval although nobody could be told")
	}
}
