package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// The ports of the signaling layer: what it needs from the room layer and from the AI
// gateway. Both are interfaces declared here and implemented elsewhere (cmd/server adapters
// over room.RoomManager, internal/ai), so signaling imports neither a hub nor ai.

// Inbound is one message that passed stages 1 to 8 of 02 section 2.8 on its way to stage 10.
// Everything in it was set or checked by the router, never taken from the client:
//
//   - Env.SenderID is the peerId of the session and Env.Timestamp the server clock;
//   - Env.RoomID equals the room of the session for every room-scoped type, and
//     Env.TargetPeerID is present exactly as the Spec's target rule requires (membership of
//     the target is the hub's check: peer.not_found);
//   - Payload is the decoded, validated and normalised payload (a pointer to the struct that
//     Spec.New builds). Env.Payload is cleared: whoever relays re-encodes from Payload and
//     never forwards the bytes the client sent (02 section 2.2).
//
// The role of the sender is not in it on purpose: the hub reads it from its own member
// table (authoritative authorization, 02 section 2.8 stage 10).
type Inbound struct {
	Spec    protocol.Spec
	Env     protocol.Envelope
	Payload protocol.Payload
	Session *Session
	// Conn is the connection the message arrived on.
	Conn room.PeerConn
}

// Dispatcher is the stage 10 port: it turns an Inbound into a hub command and submits it.
// The implementation lives in this package (01 section 2.2: router.go turns an envelope into a
// room.Command): HubDispatcher in dispatch.go, over a room.RoomManager, with one case per message
// type (room.join and room.leave from P2-T10, the others as their tasks land), and is handed to the router through
// MessageRouterOptions; cmd/server only wires it. It also owns the membership pointer of the
// session (Session.SetMembership) once a join succeeds.
//
// Dispatch is called from the reader goroutine of the connection, so it MUST NOT block
// beyond the submit: the submit context expires after 250 ms (SubmitTimeout, on the injected
// clock) and is to be used only for RoomHub.Submit (putting the command into the hub inbox),
// never for waiting on the answer. Waiting for a reply happens off the reader, on a goroutine
// of the implementation bound to ITS lifetime context (not the submit context, and not the
// connection's: a request in flight when the connection drops is still answered, on the
// connection that resumes the session).
//
// An error return means the command was not accepted: the router answers the request with
// the mapped failure (room.ErrHubBusy or an expired submit: server.busy; ErrServerDraining,
// ErrHubClosed: server.shutting_down; a *protocol.CodedError: its code; anything else:
// internal) and the Reply must not be used afterwards. On a nil return the implementation
// owes exactly one terminal call on reply for a request (OK, Typed, Fail or Err); for an
// event reply is only used to report a failure (a coalesced session.error).
type Dispatcher interface {
	Dispatch(submit context.Context, in Inbound, reply *Reply) error
}

// DispatcherFunc adapts a function to Dispatcher.
type DispatcherFunc func(submit context.Context, in Inbound, reply *Reply) error

// Dispatch implements Dispatcher.
func (f DispatcherFunc) Dispatch(submit context.Context, in Inbound, reply *Reply) error {
	return f(submit, in, reply)
}

// LocalHandler handles a message type in the router itself, without a hub (session.ping,
// the off-hub AI requests). It runs on the reader goroutine of the connection and so MUST
// NOT block: slow work (an upstream call) goes to a worker bound to the lifetime of its
// owner, which finishes the request through reply. Register one with MessageRouter.Handle.
type LocalHandler func(ctx context.Context, in Inbound, reply *Reply)

// AIBackend is the port of the AI requests that need no room state beyond membership:
// translate.request and transcribe.request run off the hub, on a per-connection worker,
// through this interface (01 section 2.5, 03 section 3.1). It is declared here and
// implemented by internal/ai (which cannot import signaling, so the signatures use only
// protocol types and strings); cmd/server injects it and P3-T12 registers the handlers that
// call it with MessageRouter.Handle.
//
// ctx carries the client's budget (30 s translate, 35 s transcribe). roomID and peerID say
// who asks, for the per-peer limits and the room token budget. An error that is a
// *protocol.CodedError (ai.*, translate.*, transcribe.*, rate.limited) is passed to the client
// as is; any other error is reported as internal. TranscribeRequest carries audio: it is
// never logged.
type AIBackend interface {
	Translate(ctx context.Context, roomID, peerID string, req protocol.TranslateRequest) (protocol.TranslateResult, error)
	Transcribe(ctx context.Context, roomID, peerID string, req protocol.TranscribeRequest) (protocol.TranscribeResult, error)
}
