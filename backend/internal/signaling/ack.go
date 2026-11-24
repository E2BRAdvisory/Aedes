package signaling

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
	"sync/atomic"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// Responses (02 sections 3.1, 3.2, 3.5, 3.6, 3.7).
//
// Every request gets exactly one terminal response: an ack{ok:false,error} on failure, and
// on success an ack{ok:true,result?} or one of the typed responses its Spec lists. A Reply
// is the handle of that one response. It is given to whoever finishes the request (the hub
// adapter, a local handler) and may be used from any goroutine; only the first terminal call
// has an effect. A response is a plain enqueued frame: nothing assumes that the client is
// waiting for it, so a client that ignores it (or sent a request without tracking it) is
// harmless.
//
// The response is queued after the frames the hub queued for the same command, as long as the
// command queues its pushes before it answers (02 section 3.6 rule 6): the connection queue is
// one FIFO and a Reply only enqueues when it is called.
//
// The response goes to the connection that the session has when it is sent, not to the one
// the request arrived on: a request that was in flight when the connection dropped is answered
// on the connection that resumed the session. It is also kept, as encoded bytes, in the dedupe
// cache of the session, so that a retry of a request whose response never arrived gets the
// same response again instead of a second execution.

// Reply is the terminal response of one inbound message.
type Reply struct {
	rt      *MessageRouter
	sess    *Session
	pipe    *connPipe
	id      string
	typ     protocol.MessageType
	request bool                   // the type is a request: it has a terminal response
	tracked atomic.Bool            // the id is in the dedupe cache: cache the response
	typed   []protocol.MessageType // typed responses the Spec allows
	done    atomic.Bool
}

func (p *Reply) claim() bool { return p.done.CompareAndSwap(false, true) }

// Done reports whether a terminal response was already given.
func (p *Reply) Done() bool { return p.done.Load() }

// OK completes the message successfully. A request gets ack{ok:true,result}; result is
// marshalled as is (nil: no result). An event gets nothing: events have no success response.
func (p *Reply) OK(result any) {
	if !p.request || !p.claim() {
		return
	}
	var raw json.RawMessage
	if result != nil {
		b, err := json.Marshal(result)
		if err != nil {
			p.rt.log.Error("signaling: response result not encodable", logging.MsgType(string(p.typ)))
			p.fail(internalBody)
			return
		}
		raw = b
	}
	p.ack(protocol.Ack{OK: true, Result: raw})
}

// Fail completes the message with a failure: ack{ok:false,error} for a request, a
// session.error (coalesced per (code, type) per second) for an event.
func (p *Reply) Fail(e protocol.ErrorBody) {
	if !p.claim() {
		return
	}
	p.fail(e)
}

// Err completes the message with the failure that err stands for: the code of a
// *protocol.CodedError, the registry mapping of the room sentinels (hub busy, draining),
// and internal for everything else, which never reaches the client verbatim.
func (p *Reply) Err(err error) {
	if !p.claim() {
		return
	}
	body, known := dispatchBody(err)
	if !known {
		p.rt.log.Warn("signaling: request failed with an uncoded error", logging.MsgType(string(p.typ)), slog.String("error_type", fmt.Sprintf("%T", err)))
	}
	p.fail(body)
}

// Typed completes a request with one of the typed responses of its Spec (session.pong,
// room.joined, lobby.waiting, room.denied, ...), carrying ackOf. roomID is the envelope
// roomId of a room-scoped response ("" for none). A type the Spec does not list is a bug
// of the caller: the request is answered with internal and the mistake logged.
func (p *Reply) Typed(typ protocol.MessageType, roomID string, payload any) {
	if !p.request || !p.claim() {
		return
	}
	if !slices.Contains(p.typed, typ) {
		p.rt.log.Error("signaling: typed response not allowed for the request", logging.MsgType(string(p.typ)), slog.String("response_type", string(typ)))
		p.fail(internalBody)
		return
	}
	b, err := encodeFrame(p.rt.clock, typ, p.id, roomID, payload)
	if err != nil {
		p.rt.log.Error("signaling: typed response not encodable", logging.MsgType(string(typ)))
		p.fail(internalBody)
		return
	}
	p.deliver(b)
}

// Remember stores the frame of the terminal response in the dedupe cache of the session, for the
// retries of the request (a no-op for an untracked request). It is called by whoever puts the
// frame on the wire BEFORE it does, so that a retry that arrives once the client has the answer
// finds it (the hub does, through room.JoinCmd.Remember). It never blocks: the cache is a mutex-guarded map.
//
// Every other terminal response (ack, Typed) is cached by deliver before it is sent, by the same
// goroutine, so only a response that someone else puts on the wire needs this.
func (p *Reply) Remember(frame []byte) {
	if p.request && p.tracked.Load() {
		p.sess.Dedupe().Remember(p.id, frame)
	}
}

// Delivered completes a request whose typed response the hub has already queued, in order after
// its own pushes, on the connection on (room.joined, lobby.waiting and room.denied, which the
// hub encodes itself so that nothing it sends later can overtake them) and, through Remember,
// already cached. Like Typed it takes the one terminal slot; unlike Typed it sends
// nothing and caches nothing, unless the session has moved to another connection since (a resume while the join was
// in flight): then the frame goes to the connection the session has now. A typ the Spec does not
// list is a bug of the caller: the request is answered with internal.
func (p *Reply) Delivered(typ protocol.MessageType, frame []byte, on room.PeerConn) {
	if !p.request || !p.claim() {
		return
	}
	if !slices.Contains(p.typed, typ) {
		p.rt.log.Error("signaling: typed response not allowed for the request", logging.MsgType(string(p.typ)), slog.String("response_type", string(typ)))
		p.fail(internalBody)
		return
	}
	if cur := p.sess.Conn(); cur != nil && cur != on {
		cur.Send(room.OutboundFrame{Bytes: frame}) // false: being closed; the cache keeps the response
	}
}

var internalBody = protocol.ErrorBody{Code: protocol.CodeInternal, Message: "internal error"}

func (p *Reply) fail(e protocol.ErrorBody) {
	if p.request {
		p.ack(protocol.Ack{OK: false, Error: &e})
		return
	}
	if conn := p.sess.Conn(); conn != nil {
		p.pipe.sessionError(conn, protocol.SessionError{ErrorBody: e, RefID: p.id, RefType: p.typ})
	}
}

func (p *Reply) ack(a protocol.Ack) {
	b, err := encodeFrame(p.rt.clock, "ack", p.id, "", a)
	if err != nil {
		p.rt.log.Error("signaling: ack not encodable", logging.MsgType(string(p.typ)))
		return
	}
	p.deliver(b)
}

// deliver caches the response for retries and queues it on the current connection.
func (p *Reply) deliver(b []byte) {
	if p.tracked.Load() {
		p.sess.Dedupe().Remember(p.id, b)
	}
	if conn := p.sess.Conn(); conn != nil {
		conn.Send(room.OutboundFrame{Bytes: b}) // false: the connection is being closed (slow consumer); the cache keeps the response
	}
}

// dispatchBody is the wire form of an error returned by a dispatcher or a handler. known is
// false for an error that carries no registry code (it is reported as internal).
func dispatchBody(err error) (body protocol.ErrorBody, known bool) {
	if ce := codedOf(err); ce != nil {
		return ce.Body(), true
	}
	if code, ok := roomErrorCode(err); ok {
		return protocol.ErrorBody{Code: code, Message: roomErrorMessage(code)}, true
	}
	return internalBody, false
}

// ---- frames ----

// encodeFrame builds one server frame: a fresh UUIDv7 id, the server clock, ackOf when answering.
func encodeFrame(clock room.Clock, typ protocol.MessageType, ackOf, roomID string, payload any) ([]byte, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("signaling: encode %s: %w", typ, err)
	}
	b, err := json.Marshal(protocol.Envelope{
		ID: logging.NewID(), Type: typ, RoomID: roomID, Payload: raw, Timestamp: clock.Now().UnixMilli(), AckOf: ackOf,
	})
	if err != nil {
		return nil, fmt.Errorf("signaling: encode %s: %w", typ, err)
	}
	return b, nil
}

// restamp returns a cached response with a fresh timestamp and the rest unchanged (same id,
// same ackOf, same payload): the answer to a duplicate request (02 section 3.5).
func restamp(clock room.Clock, cached []byte) ([]byte, bool) {
	var env protocol.Envelope
	if err := json.Unmarshal(cached, &env); err != nil {
		return nil, false
	}
	env.Timestamp = clock.Now().UnixMilli()
	b, err := json.Marshal(env)
	return b, err == nil
}

// sessionError sends a non-fatal session.error unless one with the same (code, type) went
// out less than a second ago (02 section 2.8: coalesced). It reports whether it was sent.
func (p *connPipe) sessionError(c room.PeerConn, se protocol.SessionError) bool {
	if !se.Fatal && !p.emitError(se.Code, se.RefType) {
		return false
	}
	b, err := encodeFrame(p.clock, "session.error", "", "", se)
	if err != nil {
		return false
	}
	return c.Send(room.OutboundFrame{Bytes: b})
}

// failFrame answers a frame that failed before it reached a handler: ack{ok:false} when the
// type is a request that can be correlated (the id is known), otherwise a coalesced
// session.error carrying refId and refType when known.
func (p *connPipe) failFrame(c room.PeerConn, env protocol.Envelope, request bool, body protocol.ErrorBody) {
	if request && env.ID != "" {
		b, err := encodeFrame(p.clock, "ack", env.ID, "", protocol.Ack{OK: false, Error: &body})
		if err == nil {
			c.Send(room.OutboundFrame{Bytes: b})
		}
		return
	}
	p.sessionError(c, protocol.SessionError{ErrorBody: body, RefID: env.ID, RefType: env.Type})
}
