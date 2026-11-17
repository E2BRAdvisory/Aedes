package protocol

import (
	"encoding/json"
	"slices"
	"time"
)

// The type registry: one Spec per (direction, type) row of 02 section 5.1, keyed by
// (direction, type), registered in the order of that table. It is the single source of
// the per-type policy (size budget, rate bucket, retry, back-pressure, relay, sealed
// fields, timeouts, payload struct and the one validation path), of the limits that
// DecodeEnvelopeFor applies (TypeLimitsOf) and of the TypeScript unions and tables
// that cmd/tsgen generates, so that none of them can drift from the others.
//
// protocol stays stdlib-only (D-01): rates are plain events per second, and
// internal/signaling converts them to golang.org/x/time/rate limiters.
//
// Where the table has a row with both directions, the registry has two Specs: the
// client to server one (Class request or event, with the policy of the row) and the
// server to client one (the copy delivered to the recipients, Class push, same Type;
// "C to C" relays and "C to S, S to all" rows both deliver a copy). A row that is
// server to client only has one Spec, and so has a client to server only row.

// Direction is the direction of a message, from the point of view of the server.
type Direction uint8

// Directions.
const (
	C2S Direction = iota + 1 // client to server (consumed by the server, or relayed by it)
	S2C                      // server to client (including the delivered copy of a relay)
)

// String returns "c2s" or "s2c".
func (d Direction) String() string {
	switch d {
	case C2S:
		return "c2s"
	case S2C:
		return "s2c"
	}
	return "unknown"
}

// Class is the delivery class of a message (02 section 3.1).
type Class uint8

// Classes. ClassResponse is the class of the S to C rows that the table calls "resp" and
// "resp/push": a typed terminal response to a request (Spec.Responses lists them), which
// room.joined and lobby.waiting also use as a push; the sketch of 02 section 5.19
// names only the other three.
const (
	ClassRequest  Class = iota + 1 // exactly one terminal response
	ClassEvent                     // fire and forget
	ClassPush                      // server-originated
	ClassResponse                  // typed response to a request
)

// String returns "request", "event", "push" or "response".
func (c Class) String() string {
	switch c {
	case ClassRequest:
		return "request"
	case ClassEvent:
		return "event"
	case ClassPush:
		return "push"
	case ClassResponse:
		return "response"
	}
	return "unknown"
}

// AuthLevel is the coarse authorization level checked at stage 5 of 02 section 2.8
// (the hub authorizes authoritatively). Ownership rules ("owner(x)") and the
// "presenter when locked" variants are the hub's: the registry holds the coarse level
// that every sender must have (member).
type AuthLevel uint8

// Authorization levels. AuthNone is the level of server to client Specs.
const (
	AuthNone          AuthLevel = iota // not applicable (server to client)
	AuthPre                            // connection before the handshake
	AuthSession                        // handshake completed, no room required
	AuthLobbyOrMember                  // waiting in a lobby or joined
	AuthMember                         // joined member of the envelope roomId
	AuthPresenter                      // role presenter or host
	AuthHost                           // role host
)

// String returns the lower-case name of the level ("pre", "session", "lobby_or_member", ...).
func (a AuthLevel) String() string {
	switch a {
	case AuthNone:
		return "none"
	case AuthPre:
		return "pre"
	case AuthSession:
		return "session"
	case AuthLobbyOrMember:
		return "lobby_or_member"
	case AuthMember:
		return "member"
	case AuthPresenter:
		return "presenter"
	case AuthHost:
		return "host"
	}
	return "unknown"
}

// TargetRule tells whether a client to server message carries targetPeerId.
type TargetRule uint8

// Target rules. The rule is that of the client to server Spec; a server to client Spec
// has TargetNone.
const (
	TargetNone     TargetRule = iota // targetPeerId must be absent (the message is for the room or the server)
	TargetRequired                   // targetPeerId names the single recipient or subject
	TargetOptional                   // targetPeerId narrows a broadcast to one member
)

// String returns "none", "required" or "optional".
func (t TargetRule) String() string {
	switch t {
	case TargetNone:
		return "none"
	case TargetRequired:
		return "required"
	case TargetOptional:
		return "optional"
	}
	return "unknown"
}

// Payload is a payload struct as New returns it (a pointer to the struct).
type Payload = any

// ValidateOptions carries the limits that the operator configures and that the
// registry cannot know: zero selects the default of the specification. The router and
// the hub pass the values of the live configuration.
type ValidateOptions struct {
	FileBytesMax      int64 // file.meta: features.fileTransfer.maxBytes
	AIExcerptLinesMax int   // ai.request: ai.capabilities.chat.max_excerpt_messages
	TranslateCharsMax int   // translate.request: features.translation.maxChars
}

func (o ValidateOptions) fileBytes() int64 {
	if o.FileBytesMax > 0 {
		return o.FileBytesMax
	}
	return FileBytesMaxDefault
}

func (o ValidateOptions) excerptLines() int {
	if o.AIExcerptLinesMax > 0 {
		return o.AIExcerptLinesMax
	}
	return AIExcerptLinesMaxDefault
}

func (o ValidateOptions) translateChars() int {
	if o.TranslateCharsMax > 0 {
		return o.TranslateCharsMax
	}
	return TranslateCharsMaxDefault
}

// Per-type limits of the registry that are not stated by a payload file.
const (
	// EnvelopeTokensMargin is the room that the envelope members and the payload
	// members around a large field leave in a token budget (about 20 tokens).
	EnvelopeTokensMargin = 100
	// WbUpsertTokensMax is the JSON token budget of a wb.object.upsert envelope: a
	// plaintext object of WbObjectTokensMax tokens plus the envelope.
	WbUpsertTokensMax = WbObjectTokensMax + EnvelopeTokensMargin
	// WbUpsertDepthMax is the JSON nesting depth of a wb.object.upsert envelope: a
	// plaintext object of WbObjectDepthMax levels (itself is level 1) inside the
	// payload object inside the envelope object.
	WbUpsertDepthMax = WbObjectDepthMax + 2
	// TranscribeEnvelopeOverhead is the room that the envelope and the other members
	// of transcribe.request (mimeType, language, durationMs) need around the audio.
	TranscribeEnvelopeOverhead = 1 << 10
	// TranscribeEnvelopeMaxBytes is the envelope limit of transcribe.request: the
	// largest audio field (1 MiB of base64) plus the envelope. It is below
	// EnvelopeMaxBytes, the read limit of the connection.
	TranscribeEnvelopeMaxBytes = TranscribeAudioMaxChars + TranscribeEnvelopeOverhead
	// WebRTCIceEnvelopeMaxBytes is the envelope limit of webrtc.ice (02 section 1.5).
	WebRTCIceEnvelopeMaxBytes = 2 << 10
	// RelayCopyExtraMaxBytes is what the server adds to the copy of a relayed message:
	// senderId (a UUID), version, authorId, authorName and drawerId of the largest
	// (whiteboard upsert: about 250 bytes), with room to spare. The server to client Spec of a
	// relay has the envelope budget of the client to server one plus this.
	RelayCopyExtraMaxBytes = 1 << 10
	// OutboundEnvelopeMaxBytes is the largest message that the server writes (02 section 1.5,
	// "Outbound message size"). It is the budget of the server to client types whose size is
	// that of room state and not of one client message: session.welcome (up to 16 ICE servers
	// of 16 URLs), room.joined, lobby.list, poll.list, breakout.state, wb.snapshot (a part is
	// at most 1 MiB, whole objects only), the ack that carries the result of a list, and
	// ai.done, whose text is the whole answer and has no limit in the protocol (the provider's
	// max_tokens bounds it, up to 131072 tokens).
	OutboundEnvelopeMaxBytes = 1 << 20
	// OutboundTokensMax is the JSON token budget of those messages: at most one token per two
	// bytes of the 1 MiB message.
	OutboundTokensMax = OutboundEnvelopeMaxBytes / 2
)

// outboundShape is the structural budget of the types with OutboundEnvelopeMaxBytes. A
// whiteboard object of WbObjectDepthMax levels sits four levels down in wb.snapshot, so the
// default depth is enough.
var outboundShape = DecodeLimits{MaxDepth: JSONDepthMax, MaxTokens: OutboundTokensMax}

// ackTimeoutDefault is the client ack timeout of a request that declares none (02 section 3.3).
const ackTimeoutDefault = 10 * time.Second

// Spec is the policy of one message type in one direction.
type Spec struct {
	Type  MessageType
	Dir   Direction
	Class Class
	Auth  AuthLevel
	// Target is the rule for targetPeerId of the client to server message.
	Target TargetRule
	// MaxBytes is the size limit of the whole envelope; 0 selects DefaultMessageMaxBytes.
	MaxBytes int
	// Shape bounds the JSON structure of the envelope: a zero MaxDepth or MaxTokens
	// selects the default (JSONDepthMax, DefaultJSONTokensMax). The types that carry a
	// large body (whiteboard object, annotation shape) declare larger budgets.
	Shape DecodeLimits
	// Bucket names a token bucket shared by several types ("" = a bucket of the type
	// alone). Rate is the refill in events per second (0 with Burst 1 means once per
	// connection) and Burst the capacity; types of one bucket carry the same Rate and
	// Burst. webrtc.restart also keys its bucket by target (02 section 5.1, "per target"),
	// which a Spec does not express: the router knows it.
	Bucket string
	Rate   float64
	Burst  int
	// Retry marks an effectively-once request: the client re-sends it, with the same id,
	// after a successful session.resume.
	Retry bool
	// Droppable marks a message that may be dropped under back-pressure and is never
	// grace-buffered.
	Droppable bool
	// Relay marks a message that is grace-buffered and replayed after session.resume
	// (02 section 4.6). A client to server Spec carries the flag of the copy it delivers.
	Relay bool
	// E2EE lists the JSON pointers (relative to the payload) of the Sealable fields. A
	// "*" segment stands for every element of an array.
	E2EE []string
	// Responses are the typed responses a request can get besides "ack".
	Responses []MessageType
	// Result builds an empty ack.result of a request that returns one (nil: ack without result).
	Result func() Payload
	// Timeout is the client ack timeout hint; 0 selects the default (AckTimeout).
	Timeout time.Duration
	// New builds an empty payload of the type, as a pointer. Every client to server Spec has
	// one; a server to client Spec has one whenever the payload is a struct of this package.
	New func() Payload

	// validate is the one validation path of a client to server payload: the rules of the
	// type, with the configured limits.
	validate func(p Payload, v *Validator, o ValidateOptions) error
}

// AckTimeout is the client ack timeout of the type: Timeout or the 10 s default.
func (s Spec) AckTimeout() time.Duration {
	if s.Timeout > 0 {
		return s.Timeout
	}
	return ackTimeoutDefault
}

// EnvelopeMaxBytes is the byte limit of the envelope of the type (MaxBytes or the 64 KiB default).
func (s Spec) EnvelopeMaxBytes() int {
	if s.MaxBytes > 0 {
		return s.MaxBytes
	}
	return DefaultMessageMaxBytes
}

// Limits is what DecodeEnvelopeFor applies to the type: its envelope byte budget and
// its structural limits (depth and tokens), with the defaults filled in.
func (s Spec) Limits() (maxBytes int, lim DecodeLimits) {
	lim = s.Shape
	if lim.MaxDepth <= 0 {
		lim.MaxDepth = JSONDepthMax
	}
	if lim.MaxTokens <= 0 {
		lim.MaxTokens = DefaultJSONTokensMax
	}
	return s.EnvelopeMaxBytes(), lim
}

// ValidatePayload validates (and normalises in place, see doc.go) a payload built by New
// with the rules of the type. It is the only validation path of a client to server
// payload that the registry offers, so that the types that share a struct but not its
// rules (restore, draft, the limits from the configuration) cannot be validated with
// the wrong method. A server to client Spec has none: it returns nil.
func (s Spec) ValidatePayload(p Payload, v *Validator, o ValidateOptions) error {
	if s.validate == nil {
		return nil
	}
	return s.validate(p, v, o)
}

// DecodePayload decodes the payload of an envelope of the type into a fresh payload and
// validates it. An absent payload is the empty object. A value that does not fit the
// struct is protocol.invalid_payload at "/payload" (the message never echoes the input).
// The result is normalised: the caller re-encodes it and never relays the original bytes.
func (s Spec) DecodePayload(raw json.RawMessage, o ValidateOptions) (Payload, error) {
	if s.New == nil {
		return nil, NewError(CodeProtocolUnknownType, "", "type has no payload decoder")
	}
	p := s.New()
	if len(raw) == 0 {
		raw = json.RawMessage(`{}`)
	}
	if err := json.Unmarshal(raw, p); err != nil {
		return nil, NewError(CodeProtocolInvalidPayload, "/payload", "payload does not match the schema of its type")
	}
	if err := s.ValidatePayload(p, NewValidator(), o); err != nil {
		return nil, err
	}
	return p, nil
}

type specKey struct {
	dir Direction
	t   MessageType
}

var (
	registry      = map[specKey]Spec{}
	registryOrder []Spec // registration order, that is the order of 02 section 5.1
)

// register adds a Spec. It panics on a duplicate, on a client to server Spec without a
// payload or a validation, and on a flag combination that the specification forbids, so
// that a wrong row fails at start-up and in every test of the package.
func register(s Spec) {
	k := specKey{s.Dir, s.Type}
	if _, dup := registry[k]; dup {
		panic("protocol: duplicate registration " + s.Dir.String() + " " + string(s.Type))
	}
	if s.Dir == C2S {
		if s.New == nil {
			panic("protocol: no payload for " + string(s.Type))
		}
		if s.validate == nil {
			if _, ok := s.New().(interface{ Validate(*Validator) error }); !ok {
				panic("protocol: no validation for " + string(s.Type))
			}
			s.validate = validateSelf
		}
	}
	if s.Droppable && s.Relay {
		panic("protocol: droppable and relay " + string(s.Type))
	}
	if s.Retry && s.Class != ClassRequest {
		panic("protocol: retry on a message that is not a request " + string(s.Type))
	}
	registry[k] = s
	registryOrder = append(registryOrder, s)
}

// detach copies the slices of a Spec so that a caller cannot change the registry through them.
func (s Spec) detach() Spec {
	s.E2EE = slices.Clone(s.E2EE)
	s.Responses = slices.Clone(s.Responses)
	return s
}

// Lookup returns the Spec of a type in a direction.
func Lookup(d Direction, t MessageType) (Spec, bool) {
	s, ok := registry[specKey{d, t}]
	return s.detach(), ok
}

// Specs returns the Specs of a direction in the order of 02 section 5.1. The slice is a copy.
func Specs(d Direction) []Spec {
	var out []Spec
	for _, s := range registryOrder {
		if s.Dir == d {
			out = append(out, s.detach())
		}
	}
	return out
}

// TypeLimitsOf builds the TypeLimitsFunc of a direction for DecodeEnvelopeFor: a type
// that is not registered in the direction is unknown, the others get the byte budget and
// the structural limits of their Spec. The router uses TypeLimitsOf(C2S).
func TypeLimitsOf(d Direction) TypeLimitsFunc {
	return func(t MessageType) (int, DecodeLimits, bool) {
		s, ok := Lookup(d, t)
		if !ok {
			return 0, DecodeLimits{}, false
		}
		maxBytes, lim := s.Limits()
		return maxBytes, lim, true
	}
}

// ---- validation wrappers ----------------------------------------------------

// validateSelf calls the Validate method of the payload.
func validateSelf(p Payload, v *Validator, _ ValidateOptions) error {
	return p.(interface{ Validate(*Validator) error }).Validate(v)
}

// validateFn is the signature of Spec.validate.
type validateFn = func(p Payload, v *Validator, o ValidateOptions) error

// plainRule wraps a method of a payload struct that has the usual signature, for the
// types that share a struct with another type but have other rules (restore, draft).
func plainRule[T any](fn func(*T, *Validator) error) validateFn {
	return func(p Payload, v *Validator, _ ValidateOptions) error {
		t, ok := p.(*T)
		if !ok {
			return NewError(CodeInternal, "", "payload of the wrong type")
		}
		return fn(t, v)
	}
}

// configuredRule wraps a method that takes a limit from the configuration.
func configuredRule[T any](fn func(*T, *Validator, ValidateOptions) error) validateFn {
	return func(p Payload, v *Validator, o ValidateOptions) error {
		t, ok := p.(*T)
		if !ok {
			return NewError(CodeInternal, "", "payload of the wrong type")
		}
		return fn(t, v, o)
	}
}

// ---- construction helpers ---------------------------------------------------

// newOf builds the payload constructor of a struct type.
func newOf[T any]() Payload { return new(T) }

// rateRule is the rate limit of a row: a bucket name ("" for a bucket of the type alone),
// events per second and burst.
type rateRule struct {
	bucket string
	rate   float64
	burst  int
}

func perSec(n float64, burst int) rateRule { return rateRule{rate: n, burst: burst} }
func perMin(n float64, burst int) rateRule { return rateRule{rate: n / 60, burst: burst} }
func every(sec float64, burst int) rateRule {
	return rateRule{rate: 1 / sec, burst: burst}
}
func (r rateRule) shared(bucket string) rateRule { r.bucket = bucket; return r }

// oncePerConn is "1 per conn": a bucket of one token that is never refilled.
var oncePerConn = rateRule{burst: 1}

// Shared buckets of 02 section 5.1.
var (
	rRoomCtl = perSec(2, 5).shared("room_ctl")
	rLobby   = perSec(10, 20).shared("lobby")
	rMod     = perSec(2, 10).shared("mod")
	rSDP     = perSec(5, 20).shared("sdp")
	rWb      = perSec(30, 120).shared("wb")
	rAnn     = perSec(20, 60).shared("ann")
	rFile    = perSec(5, 20).shared("file")
	rPoll    = perSec(10, 3).shared("poll")
	rBo      = perSec(10, 3).shared("bo")
)

// c2s starts a client to server Spec.
func c2s(t MessageType, class Class, auth AuthLevel, r rateRule, n func() Payload) Spec {
	return Spec{Type: t, Dir: C2S, Class: class, Auth: auth, Bucket: r.bucket, Rate: r.rate, Burst: r.burst, New: n}
}

// s2c starts a server to client Spec.
func s2c(t MessageType, class Class, n func() Payload) Spec {
	return Spec{Type: t, Dir: S2C, Class: class, New: n}
}

func (s Spec) retry() Spec                     { s.Retry = true; return s }
func (s Spec) target(r TargetRule) Spec        { s.Target = r; return s }
func (s Spec) result(n func() Payload) Spec    { s.Result = n; return s }
func (s Spec) responses(t ...MessageType) Spec { s.Responses = t; return s }
func (s Spec) timeout(d time.Duration) Spec    { s.Timeout = d; return s }
func (s Spec) sealed(pointers ...string) Spec  { s.E2EE = pointers; return s }
func (s Spec) drop() Spec                      { s.Droppable = true; return s }
func (s Spec) relayed() Spec                   { s.Relay = true; return s }
func (s Spec) validated(fn validateFn) Spec    { s.validate = fn; return s }
func (s Spec) big(maxBytes int, shape DecodeLimits) Spec {
	s.MaxBytes, s.Shape = maxBytes, shape
	return s
}

// registerPair registers a client to server Spec and the server to client Spec of the copy
// that it delivers: same type, Class push, the flags that describe the message itself
// (Droppable, Relay, E2EE) and, unless n is given, the same payload struct.
func registerPair(c Spec, n func() Payload) {
	register(c)
	if n == nil {
		n = c.New
	}
	d := s2c(c.Type, ClassPush, n)
	// The copy carries what the original does and the members that the server adds.
	d.MaxBytes, d.Shape = c.EnvelopeMaxBytes()+RelayCopyExtraMaxBytes, c.Shape
	d.Droppable, d.Relay, d.E2EE = c.Droppable, c.Relay, c.E2EE
	register(d)
}

// annotation shapes and the points of a move carry up to 2048 points: a larger envelope
// and token budget than the default (AnnotateShapeEnvelopeMaxBytes, AnnotateShapeTokensMax).
var shapeBudget = DecodeLimits{MaxTokens: AnnotateShapeTokensMax}

// init builds the registry: one register call per row of 02 section 5.1, in the order of the table.
func init() {
	// ---- session (rows 1-10) ----
	register(c2s("session.hello", ClassRequest, AuthPre, oncePerConn, newOf[SessionHello]).
		responses("session.welcome"))
	register(c2s("session.resume", ClassRequest, AuthPre, oncePerConn, newOf[SessionResume]).
		responses("session.welcome"))
	register(c2s("session.ping", ClassRequest, AuthSession, perSec(1, 3), newOf[SessionPing]).
		responses("session.pong"))
	register(c2s("session.ice_refresh", ClassRequest, AuthSession, every(60, 2), newOf[SessionICERefresh]).
		result(newOf[ICEConfig]))
	register(s2c("session.welcome", ClassResponse, newOf[SessionWelcome]).big(OutboundEnvelopeMaxBytes, outboundShape))
	register(s2c("session.pong", ClassResponse, newOf[SessionPong]))
	register(s2c("session.error", ClassPush, newOf[SessionError]))
	register(s2c("session.shutdown", ClassPush, newOf[SessionShutdown]))
	register(s2c("session.kicked", ClassPush, newOf[SessionKicked]))
	register(s2c("ack", ClassResponse, newOf[Ack]).big(OutboundEnvelopeMaxBytes, outboundShape))

	// ---- room (rows 11-24) ----
	register(c2s("room.join", ClassRequest, AuthSession, perSec(1, 3), newOf[RoomJoin]).
		responses("room.joined", "lobby.waiting", "room.denied").timeout(20 * time.Second))
	register(c2s("room.leave", ClassRequest, AuthLobbyOrMember, perSec(1, 2), newOf[RoomLeave]).retry())
	register(c2s("room.lock", ClassRequest, AuthPresenter, rRoomCtl, newOf[RoomLock]).retry())
	register(c2s("room.unlock", ClassRequest, AuthPresenter, rRoomCtl, newOf[RoomUnlock]).retry())
	register(c2s("room.joinlock.set", ClassRequest, AuthPresenter, rRoomCtl, newOf[RoomJoinLockSet]).retry())
	register(c2s("room.password.check", ClassRequest, AuthSession, perSec(1, 3), newOf[RoomPasswordCheck]).
		result(newOf[RoomPasswordCheckResult]))
	register(s2c("room.joined", ClassResponse, newOf[RoomJoined]).big(OutboundEnvelopeMaxBytes, outboundShape))
	register(s2c("room.denied", ClassResponse, newOf[RoomDenied]))
	register(s2c("room.peer.joined", ClassPush, newOf[RoomPeerJoined]))
	register(s2c("room.peer.left", ClassPush, newOf[RoomPeerLeft]))
	register(s2c("room.peer.updated", ClassPush, newOf[RoomPeerUpdated]))
	register(s2c("room.updated", ClassPush, newOf[RoomUpdated]))
	register(s2c("room.timelimit.started", ClassPush, newOf[TimeLimitStarted]))
	register(s2c("room.timelimit.ended", ClassPush, newOf[TimeLimitEnded]))

	// ---- lobby (rows 25-33) ----
	register(s2c("lobby.waiting", ClassResponse, newOf[LobbyWaiting]))
	register(s2c("lobby.admitted", ClassPush, newOf[LobbyAdmitted]))
	register(s2c("lobby.rejected", ClassPush, newOf[LobbyRejected]))
	register(s2c("lobby.list", ClassPush, newOf[LobbyList]).big(OutboundEnvelopeMaxBytes, outboundShape))
	register(c2s("lobby.accept", ClassRequest, AuthPresenter, rLobby, newOf[LobbyAccept]).
		retry().target(TargetRequired).result(newOf[LobbyChangedResult]))
	register(c2s("lobby.reject", ClassRequest, AuthPresenter, rLobby, newOf[LobbyReject]).
		retry().target(TargetRequired).result(newOf[LobbyChangedResult]))
	register(c2s("lobby.accept_all", ClassRequest, AuthPresenter, perSec(1, 3), newOf[LobbyAcceptAll]).
		retry().result(newOf[LobbyCountResult]))
	register(c2s("lobby.reject_all", ClassRequest, AuthPresenter, perSec(1, 3), newOf[LobbyRejectAll]).
		retry().result(newOf[LobbyCountResult]))
	register(c2s("lobby.set", ClassRequest, AuthPresenter, rRoomCtl, newOf[LobbySet]).retry())

	// ---- peer (rows 34-35) ----
	register(c2s("peer.status", ClassEvent, AuthMember, perSec(10, 20), newOf[PeerStatus]))
	register(c2s("peer.rename", ClassRequest, AuthMember, every(5, 3), newOf[PeerRename]).retry())

	// ---- moderation (rows 36-44) ----
	// The four targeted actions carry targetPeerId or, without it, mean every member but the sender;
	// the delivered copy is replayed after a resume (02 section 4.6).
	for _, row := range []struct {
		t MessageType
		n func() Payload
	}{
		{"moderation.mute", newOf[ModerationMute]},
		{"moderation.hide", newOf[ModerationHide]},
		{"moderation.stop_screen", newOf[ModerationStopScreen]},
		{"moderation.noise_suppression", newOf[ModerationNoiseSuppression]},
	} {
		registerPair(c2s(row.t, ClassRequest, AuthPresenter, rMod, row.n).
			retry().target(TargetOptional).relayed().result(newOf[ModerationResult]), nil)
	}
	register(c2s("moderation.kick", ClassRequest, AuthPresenter, rMod, newOf[ModerationKick]).
		retry().target(TargetRequired).result(newOf[ModerationResult]))
	register(c2s("moderation.ban", ClassRequest, AuthPresenter, rMod, newOf[ModerationBan]).
		retry().target(TargetRequired).result(newOf[ModerationResult]))
	register(c2s("moderation.eject_all", ClassRequest, AuthPresenter, every(10, 1), newOf[ModerationEjectAll]).
		retry().result(newOf[ModerationResult]))
	registerPair(c2s("moderation.recording_notice", ClassRequest, AuthPresenter, rMod, newOf[ModerationRecordingNotice]).retry(), nil)
	register(c2s("moderation.role.set", ClassRequest, AuthHost, perSec(1, 3), newOf[ModerationRoleSet]).
		retry().target(TargetRequired))

	// ---- webrtc (rows 45-48) ----
	registerPair(c2s("webrtc.offer", ClassEvent, AuthMember, rSDP, newOf[WebRTCOffer]).target(TargetRequired).relayed(), nil)
	registerPair(c2s("webrtc.answer", ClassEvent, AuthMember, rSDP, newOf[WebRTCAnswer]).target(TargetRequired).relayed(), nil)
	registerPair(c2s("webrtc.ice", ClassEvent, AuthMember, perSec(100, 300), newOf[WebRTCIce]).
		target(TargetRequired).relayed().big(WebRTCIceEnvelopeMaxBytes, DecodeLimits{}), nil)
	registerPair(c2s("webrtc.restart", ClassEvent, AuthMember, every(5, 3), newOf[WebRTCRestart]).target(TargetRequired).relayed(), nil)

	// ---- chat (rows 49-50) ----
	registerPair(c2s("chat.relay", ClassRequest, AuthMember, perSec(5, 20), newOf[ChatRelay]).
		target(TargetOptional).relayed().sealed("/body").result(newOf[ChatRelayResult]), nil)
	registerPair(c2s("chat.room_emoji", ClassEvent, AuthMember, perSec(3, 6), newOf[ChatRoomEmoji]), nil)

	// ---- caption (rows 51-54) ----
	registerPair(c2s("caption.request_start", ClassRequest, AuthPresenter, perSec(1, 3), newOf[CaptionRequestStart]).retry().relayed(), nil)
	registerPair(c2s("caption.stop", ClassRequest, AuthPresenter, perSec(1, 3), newOf[CaptionStop]).retry().relayed(), nil)
	registerPair(c2s("caption.consent", ClassEvent, AuthMember, perSec(2, 5), newOf[CaptionConsent]).target(TargetRequired).relayed(), nil)
	registerPair(c2s("caption.relay", ClassEvent, AuthMember, perSec(5, 10), newOf[CaptionRelay]).relayed().sealed("/body"), nil)

	// ---- whiteboard (rows 55-60) ----
	register(c2s("wb.snapshot.get", ClassRequest, AuthMember, every(5, 2), newOf[WbSnapshotGet]).
		timeout(15 * time.Second).result(newOf[WbSnapshotGetResult]))
	register(s2c("wb.snapshot", ClassPush, newOf[WbSnapshot]).sealed("/objects/*/object").big(OutboundEnvelopeMaxBytes, outboundShape))
	registerPair(c2s("wb.object.upsert", ClassRequest, AuthMember, rWb, newOf[WbObjectUpsert]).
		retry().sealed("/object").result(newOf[WbVersionResult]).
		big(WbUpsertEnvelopeMaxBytes, DecodeLimits{MaxDepth: WbUpsertDepthMax, MaxTokens: WbUpsertTokensMax}), newOf[WbObjectUpserted])
	registerPair(c2s("wb.object.remove", ClassRequest, AuthMember, rWb, newOf[WbObjectRemove]).
		retry().result(newOf[WbVersionResult]), newOf[WbObjectRemoved])
	registerPair(c2s("wb.pointer", ClassEvent, AuthMember, perSec(40, 40), newOf[WbPointer]).drop(), nil)
	registerPair(c2s("wb.action", ClassRequest, AuthPresenter, perSec(2, 10), newOf[WbAction]).
		retry().result(newOf[WbVersionResult]), nil)

	// ---- annotations (rows 61-75) ----
	registerPair(c2s("annotate.permissions", ClassRequest, AuthMember, perSec(1, 3), newOf[AnnotatePermissions]).retry(), nil)
	registerPair(c2s("annotate.stroke", ClassEvent, AuthMember, perSec(60, 120), newOf[AnnotateStroke]).drop().sealed("/stroke"), nil)
	registerPair(c2s("annotate.laser", ClassEvent, AuthMember, perSec(60, 60), newOf[AnnotateLaser]).drop().sealed("/point"), nil)
	registerPair(c2s("annotate.shape.create", ClassRequest, AuthMember, rAnn, newOf[AnnotateShapeCreate]).
		retry().sealed("/shape").big(AnnotateShapeEnvelopeMaxBytes, shapeBudget), nil)
	registerPair(c2s("annotate.shape.restore", ClassRequest, AuthMember, rAnn, newOf[AnnotateShapeCreate]).
		retry().sealed("/shape").big(AnnotateShapeEnvelopeMaxBytes, shapeBudget).
		validated(plainRule((*AnnotateShapeCreate).ValidateRestore)), nil)
	registerPair(c2s("annotate.shape.move", ClassRequest, AuthMember, rAnn, newOf[AnnotateShapeMove]).
		retry().sealed("/points").big(AnnotateShapeEnvelopeMaxBytes, shapeBudget), nil)
	registerPair(c2s("annotate.shape.delete", ClassRequest, AuthMember, rAnn, newOf[AnnotateRef]).retry(), nil)
	registerPair(c2s("annotate.shape.clear", ClassRequest, AuthMember, rAnn, newOf[AnnotateClear]).retry(), nil)
	registerPair(c2s("annotate.text.draft", ClassEvent, AuthMember, perSec(20, 40), newOf[AnnotateText]).
		drop().sealed("/text").validated(plainRule((*AnnotateText).ValidateDraft)), nil)
	registerPair(c2s("annotate.text.create", ClassRequest, AuthMember, rAnn, newOf[AnnotateText]).retry().sealed("/text"), nil)
	registerPair(c2s("annotate.text.restore", ClassRequest, AuthMember, rAnn, newOf[AnnotateText]).
		retry().sealed("/text").validated(plainRule((*AnnotateText).ValidateRestore)), nil)
	registerPair(c2s("annotate.text.update", ClassRequest, AuthMember, rAnn, newOf[AnnotateText]).retry().sealed("/text"), nil)
	registerPair(c2s("annotate.text.move", ClassRequest, AuthMember, rAnn, newOf[AnnotateTextMove]).retry().sealed("/pos"), nil)
	registerPair(c2s("annotate.text.delete", ClassRequest, AuthMember, rAnn, newOf[AnnotateRef]).retry(), nil)
	registerPair(c2s("annotate.text.clear", ClassRequest, AuthMember, rAnn, newOf[AnnotateClear]).retry(), nil)

	// ---- file, player, geo (rows 76-83) ----
	registerPair(c2s("file.meta", ClassRequest, AuthMember, rFile, newOf[FileMetaMsg]).
		target(TargetOptional).relayed().sealed("/meta").result(newOf[FileMetaResult]).
		validated(configuredRule(func(p *FileMetaMsg, v *Validator, o ValidateOptions) error { return p.ValidateMax(v, o.fileBytes()) })), nil)
	registerPair(c2s("file.abort", ClassEvent, AuthMember, rFile, newOf[FileAbort]).target(TargetOptional).relayed(), nil)
	registerPair(c2s("file.receive_abort", ClassEvent, AuthMember, rFile, newOf[FileReceiveAbort]).target(TargetRequired).relayed(), nil)
	registerPair(c2s("player.open", ClassRequest, AuthMember, perSec(1, 3), newOf[PlayerOpen]).target(TargetOptional).relayed(), nil)
	registerPair(c2s("player.close", ClassRequest, AuthMember, perSec(1, 3), newOf[PlayerClose]).target(TargetOptional).relayed(), nil)
	registerPair(c2s("geo.request", ClassRequest, AuthPresenter, every(10, 2), newOf[GeoRequest]).target(TargetRequired).relayed(), nil)
	registerPair(c2s("geo.grant", ClassRequest, AuthMember, perSec(1, 3), newOf[GeoGrant]).
		target(TargetRequired).relayed().sealed("/position"), nil)
	registerPair(c2s("geo.deny", ClassRequest, AuthMember, perSec(1, 3), newOf[GeoDeny]).target(TargetRequired).relayed(), nil)

	// ---- poll (rows 84-90) ----
	register(c2s("poll.create", ClassRequest, AuthMember, rPoll, newOf[PollCreate]).retry().result(newOf[PollCreateResult]))
	register(c2s("poll.vote", ClassRequest, AuthMember, rPoll, newOf[PollVote]).retry())
	register(c2s("poll.close", ClassRequest, AuthMember, rPoll, newOf[PollRef]).retry())
	register(c2s("poll.delete", ClassRequest, AuthMember, rPoll, newOf[PollRef]).retry())
	register(c2s("poll.list", ClassRequest, AuthMember, perSec(1, 3), newOf[PollListRequest]).result(newOf[PollList]))
	register(s2c("poll.list", ClassPush, newOf[PollList]).big(OutboundEnvelopeMaxBytes, outboundShape))
	register(s2c("poll.update", ClassPush, newOf[PollUpdate]))
	register(s2c("poll.deleted", ClassPush, newOf[PollDeleted]))

	// ---- breakout (rows 91-101) ----
	register(c2s("breakout.state", ClassRequest, AuthMember, rBo, newOf[BreakoutStateRequest]).result(newOf[BreakoutState]))
	register(s2c("breakout.state", ClassPush, newOf[BreakoutStatePush]).big(OutboundEnvelopeMaxBytes, outboundShape))
	register(c2s("breakout.open", ClassRequest, AuthPresenter, rBo, newOf[BreakoutOpen]).retry().result(newOf[BreakoutOpenResult]))
	register(c2s("breakout.close", ClassRequest, AuthPresenter, rBo, newOf[BreakoutClose]).retry())
	register(c2s("breakout.move", ClassRequest, AuthPresenter, rBo, newOf[BreakoutMoveReq]).
		retry().target(TargetRequired).result(newOf[BreakoutMoveResult]))
	register(s2c("breakout.move", ClassPush, newOf[BreakoutMoveOrder]).relayed())
	register(c2s("breakout.join", ClassRequest, AuthPresenter, rBo, newOf[BreakoutJoin]).retry())
	register(c2s("breakout.return", ClassRequest, AuthMember, rBo, newOf[BreakoutReturn]).retry())
	register(c2s("breakout.broadcast", ClassRequest, AuthPresenter, perSec(1, 3), newOf[BreakoutBroadcast]).
		retry().result(newOf[BreakoutBroadcastResult]))
	register(c2s("breakout.help", ClassRequest, AuthMember, rBo, newOf[BreakoutHelpReq]).retry().result(newOf[BreakoutHelpResult]))
	register(s2c("breakout.help", ClassPush, newOf[BreakoutHelpNotice]))
	register(s2c("breakout.ticket", ClassPush, newOf[BreakoutTicket]).relayed())
	register(s2c("breakout.message", ClassPush, newOf[BreakoutMessage]).relayed())
	register(s2c("breakout.warning", ClassPush, newOf[BreakoutWarning]))

	// ---- ai, translate, transcribe (rows 102-109) ----
	// ai.chunk is droppable for the members other than the requester only (02 section 1.7); the
	// signaling layer applies that rule per recipient, so the Spec does not flag the type.
	register(c2s("ai.request", ClassRequest, AuthMember, perMin(6, 3), newOf[AIRequest]).
		timeout(10 * time.Second).result(newOf[AIRequestResult]).
		validated(configuredRule(func(p *AIRequest, v *Validator, o ValidateOptions) error { return p.ValidateMax(v, o.excerptLines()) })))
	register(c2s("ai.cancel", ClassRequest, AuthMember, perSec(2, 4), newOf[AICancel]))
	register(s2c("ai.chunk", ClassPush, newOf[AIChunk]).relayed())
	register(s2c("ai.done", ClassPush, newOf[AIDone]).relayed().big(OutboundEnvelopeMaxBytes, outboundShape))
	register(s2c("ai.error", ClassPush, newOf[AIError]).relayed())
	register(c2s("translate.request", ClassRequest, AuthMember, perMin(20, 5), newOf[TranslateRequest]).
		timeout(30 * time.Second).result(newOf[TranslateResult]).
		validated(configuredRule(func(p *TranslateRequest, v *Validator, o ValidateOptions) error {
			return p.ValidateMax(v, o.translateChars())
		})))
	register(c2s("transcribe.request", ClassRequest, AuthMember, perMin(40, 5), newOf[TranscribeRequest]).
		timeout(35*time.Second).result(newOf[TranscribeResult]).
		big(TranscribeEnvelopeMaxBytes, DecodeLimits{}))
	register(s2c("ai.policy", ClassPush, newOf[AIPolicy]))

	// ---- session.token.refresh (row 110) ----
	register(c2s("session.token.refresh", ClassRequest, AuthMember, every(60, 3), newOf[SessionTokenRefresh]).
		result(newOf[APITokenGrant]))
}

// registeredTypes returns the distinct type names of the registry, sorted.
func registeredTypes() []MessageType {
	seen := map[MessageType]bool{}
	var out []MessageType
	for _, s := range registryOrder {
		if !seen[s.Type] {
			seen[s.Type] = true
			out = append(out, s.Type)
		}
	}
	slices.Sort(out)
	return out
}
