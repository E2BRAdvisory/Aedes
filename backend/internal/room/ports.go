package room

import (
	"context"
	"net/netip"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// This file lists every interface the room package consumes. Implementations
// live elsewhere (signaling, turn, ai, cmd/server) and are injected through
// Deps, so room never imports them.

// OutboundFrame is one pre-encoded WebSocket text frame.
type OutboundFrame struct {
	// Bytes is encoded once per broadcast and shared read-only by every recipient:
	// neither the hub nor the connection may modify it.
	Bytes []byte
	// Droppable marks frames the connection may discard under backpressure
	// (02 section 1.7: wb.pointer, annotate.*, broadcast ai.chunk).
	Droppable bool
}

// PeerConn is the hub's only view of a WebSocket. It is implemented by
// signaling.conn. Both methods MUST return immediately: the hub calls them
// from its own goroutine, and a slow client must never slow the room.
type PeerConn interface {
	ID() ConnID
	// Send enqueues f on the bounded outbound queue. It returns false when f was
	// not queued (the queue is full of non-droppable frames); the connection is then
	// being closed with 4008 slow_consumer. The hub counts the failure and also
	// calls Close defensively.
	Send(f OutboundFrame) bool
	// Close schedules a close frame; idempotent, non-blocking.
	Close(code protocol.CloseCode, reason string)
	RemoteIP() netip.Addr
}

// TurnIssuer issues ephemeral TURN credentials (implemented by internal/turn).
// Issue is pure CPU (HMAC) and may be called inside the hub.
type TurnIssuer interface {
	Issue(peer PeerID, now time.Time) (servers []protocol.ICEServer, expiresAt time.Time)
}

// ICEIssuer is the richer, optional form of TurnIssuer: it returns the whole ICEConfig of a
// peer (servers, transport policy, expiry), so that turn.force_relay reaches room.joined. The hub
// uses it when the injected TurnIssuer also implements it and falls back to TurnIssuer.Issue with
// the "all" policy otherwise. Pure CPU, called inside the hub.
type ICEIssuer interface {
	ICE(peer PeerID, now time.Time) protocol.ICEConfig
}

// TokenService is the slice of *auth.ServiceTokens the hub needs: both calls are pure CPU (an
// HMAC), so they may run on the hub goroutine. A nil TokenService means: no breakout ticket can
// be verified (a join with a ticket is denied) and room.joined carries an empty apiToken.
type TokenService interface {
	// IssueAPIToken mints the room-scoped REST token of a member (15 min).
	IssueAPIToken(c auth.APIClaims) (token string, issued auth.APIClaims, err error)
	// VerifyBreakoutTicket checks signature, expiry and claims of a breakout ticket; the
	// bindings (room, client uuid, identity) are the hub's.
	VerifyBreakoutTicket(token string, returnWindow time.Duration) (auth.BreakoutClaims, error)
}

// EventSink receives domain events (webhooks, metrics, email).
// Publish MUST NOT block. The manager additionally decouples hubs from the sink
// through a bounded queue and a delivery goroutine, so even a sink that blocks
// forever only costs dropped events (counted in Metrics.EventDropped); it never
// stalls a hub.
type EventSink interface {
	Publish(e Event)
}

// AIRunner runs a broadcast @ai request (R10). Implemented by an adapter in
// internal/ai, injected in cmd/server. Start MUST NOT block: it spawns the
// upstream stream and returns. emit is called from the worker goroutine; the
// hub-side wrapper turns each event into an AIChunkCmd/AIDoneCmd/AIErrorCmd and
// Submits it (those commands arrive with the AI tasks, P2-T27/P3-T12).
type AIRunner interface {
	Start(ctx context.Context, req AIRunRequest, emit func(AIEvent)) (cancel func(), err error)
}

// AIRunRequest is a broadcast AI request assembled by the hub.
type AIRunRequest struct {
	RequestID   string
	RequestedBy PeerID
	Prompt      string
	ProviderID  string // optional
	Model       string // optional
	Context     []AIThreadEntry
}

// AIThreadEntry is one turn of the per-room shared AI thread (display names already resolved).
type AIThreadEntry struct {
	Role    string // "user" | "assistant"
	Name    string
	Content string
}

// AIEvent is a streamed fragment. There is no sequence number: the hub assigns
// the monotonic ai.chunk seq when it processes the chunk command.
type AIEvent struct {
	RequestID string
	Delta     string
	Done      bool
	Err       *protocol.ErrorBody
}

// Metrics is the narrow counter port of the room package. cmd/server adapts it
// to Prometheus (aedes_hub_panics_total, ...). All methods are non-blocking.
type Metrics interface {
	// HubPanic counts a recovered panic inside a command handler (aedes_hub_panics_total).
	HubPanic()
	// EventDropped counts an event dropped because the event queue was full.
	EventDropped()
	// HubRebuilt counts a hub rebuilt after repeated panics.
	HubRebuilt()
	// SendDropped counts a frame the hub could not enqueue on a peer connection.
	SendDropped()
}

// NopMetrics discards every count.
type NopMetrics struct{}

// HubPanic implements Metrics.
func (NopMetrics) HubPanic() {}

// HubRebuilt implements Metrics.
func (NopMetrics) HubRebuilt() {}

// EventDropped implements Metrics.
func (NopMetrics) EventDropped() {}

// SendDropped implements Metrics.
func (NopMetrics) SendDropped() {}
