package room

import (
	"context"
	"log/slog"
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
	// Relay marks the copy of a relay addressed to one member (hub.relayTo sets it): a member in
	// its resume grace keeps such a frame in the grace buffer and gets it again after the snapshot of
	// the resume, whereas every other frame (a state push, which the snapshot supersedes) is dropped
	// for it (grace.go). A live connection ignores the flag.
	Relay bool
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

// QueueDepther is the optional extension of a PeerConn that can report how much it still holds in its outbound
// queue (msgs frames, bytes bytes), signaling.conn does. The hub uses it for flow control of bulk deliveries that
// must not overflow the queue of a slow link (the whiteboard snapshot, whiteboard.go): it sends the next part only
// when what is queued plus the part stays under a threshold. A PeerConn without it (a fake, a GraceSink) is sent to at
// the fixed pace of the burst. The call is cheap, non-blocking and safe from the hub goroutine.
type QueueDepther interface {
	QueueDepth() (msgs, bytes int)
}

// SessionEnder is the optional extension of a PeerConn that can end the session behind it, not only close
// the connection: after EndSession the session cannot be resumed, in whatever state the connection is (hub.endSession,
// grace.go). Implemented by signaling.conn and by GraceSink.
type SessionEnder interface {
	EndSession(code protocol.CloseCode, reason string)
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
// be verified or issued (a join with a ticket is denied, breakout.open is server.unavailable) and
// room.joined carries an empty apiToken.
type TokenService interface {
	// IssueAPIToken mints the room-scoped REST token of a member (15 min).
	IssueAPIToken(c auth.APIClaims) (token string, issued auth.APIClaims, err error)
	// VerifyBreakoutTicket checks signature, expiry and claims of a breakout ticket; the
	// bindings (room, client uuid, identity) are the hub's.
	VerifyBreakoutTicket(token string, returnWindow time.Duration) (auth.BreakoutClaims, error)
	// IssueBreakoutTicket mints a ticket (12 h) and returns it with the claims as issued (the jti, the expiry). The parent
	// of a breakout session registers the jti (breakout.go). The token is a secret.
	IssueBreakoutTicket(c auth.BreakoutClaims) (token string, issued auth.BreakoutClaims, err error)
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
// internal/ai, injected in cmd/server. Start MUST NOT block (no I/O, no wait on the network): it
// admits the request (limits, provider and model resolution: pure CPU, and it fails with a
// *protocol.CodedError that the hub puts in the ack), spawns the upstream stream on its own goroutine
// and returns. The hub passes a context that ends with the room (and with a rebuild of its hub):
// the run must stop with it, and cancel stops it earlier (idempotent, non-blocking).
//
// emit is called from the worker goroutine of the run, one call at a time and in order; it never
// blocks the hub: the hub-side wrapper turns each event into an AIChunkCmd, AIDoneCmd or AIErrorCmd
// and Submits it (consecutive chunks that cannot be submitted in time are merged, a terminal event is
// retried until the hub takes it or ends). A run ends with exactly one terminal event (Done or Err),
// unless the room ended first. emit may be called after the room ended: it then does nothing.
type AIRunner interface {
	Start(ctx context.Context, req AIRunRequest, emit func(AIEvent)) (cancel func(), err error)
}

// AIRunRequest is a broadcast AI request assembled by the hub. The prompt, the excerpt and the thread
// are user content: they are never logged (the type renders without them).
type AIRunRequest struct {
	RequestID string
	// RoomID and RequestedBy say who asks, for the limits of the runner; RequesterName is the hub's
	// display name of the requester, never the client's.
	RoomID        RoomID
	RequestedBy   PeerID
	RequesterName string
	// IP is the address of the requester's connection (invalid when unknown): the per-IP bucket.
	IP         netip.Addr
	Prompt     string
	ProviderID string // always set by the hub: a provider of the policy
	Model      string // always set by the hub: the default model or one the policy lists
	// Temperature and MaxTokens are the optional sampling parameters of the request (0 / nil: the
	// provider's own).
	Temperature *float64
	MaxTokens   int
	// Excerpt is the untrusted chat excerpt the requester attached, with the display names resolved by
	// the hub from the peer ids ("Former participant" for an id that is not a member).
	Excerpt []AIExcerptEntry
	// Context is the shared AI thread of the room, oldest first (see AIThreadTurns).
	Context []AIThreadEntry
}

// String, GoString and LogValue keep the prompt, the excerpt and the thread out of any rendering.
func (r AIRunRequest) String() string {
	return "room.AIRunRequest{id=" + r.RequestID + " room=" + string(r.RoomID) + "}"
}

// GoString implements fmt.GoStringer.
func (r AIRunRequest) GoString() string { return r.String() }

// LogValue implements slog.LogValuer.
func (r AIRunRequest) LogValue() slog.Value {
	return slog.GroupValue(slog.String("request", r.RequestID), slog.String("room_id", string(r.RoomID)),
		slog.String("provider", r.ProviderID), slog.String("model", r.Model),
		slog.Int("excerpt", len(r.Excerpt)), slog.Int("context", len(r.Context)))
}

// AIExcerptEntry is one line of the chat excerpt of a request, with the name resolved by the hub.
type AIExcerptEntry struct {
	Name string
	At   time.Time
	Text string
}

// AIThreadEntry is one turn of the per-room shared AI thread (display names already resolved).
type AIThreadEntry struct {
	Role    string // "user" | "assistant"
	Name    string
	Content string
}

// AIEvent is a streamed fragment. There is no sequence number: the hub assigns
// the monotonic ai.chunk seq when it processes the chunk command. Exactly one of the three shapes:
// a chunk (Delta), the end of the answer (Done, with the whole Text) or a failure (Err).
type AIEvent struct {
	RequestID string
	Delta     string
	Done      bool
	// Text, FinishReason and Usage are those of a Done event: the whole answer (what a recipient that
	// dropped chunks, or joined mid-stream, converges on).
	Text         string
	FinishReason protocol.AIFinishReason
	Usage        *protocol.AIUsage
	Err          *protocol.ErrorBody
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
