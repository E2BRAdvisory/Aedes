// Package protocol defines the wire contract of aedes.v1: the signaling
// envelope, the error registry, the identifier grammars, the text normalisation,
// the DataChannel messages and the payload struct of every message type
// (02-SIGNALING-PROTOCOL.md sections 2, 5 and 7), with their validators. It is
// stdlib-only except for golang.org/x/text/unicode/norm (NFC, 02 section 2.7), and
// the TypeScript contract of the frontend is generated from it.
//
// # Validate and CheckInvariants
//
// A payload struct has up to two methods, both taking a *Validator and returning
// a *CodedError whose Field is the JSON pointer of the offending field (the
// Validator is rooted at "/payload"; nested values use Validator.At and
// Validator.AtIndex).
//
//   - Validate holds the rules that the specification writes down: lengths,
//     ranges, enums, grammars, required members. A client to server payload is
//     validated by the connection reader before the hub acts on it or relays it,
//     and Validate may normalise its text fields in place (NFC, controls stripped,
//     trimmed) and clear the members that only the server may set; so the caller
//     must re-encode the struct and never relay the original bytes.
//   - CheckInvariants holds the rules that this package derived (ordering of
//     peers, formats of TURN credentials, cross-field consistency, bounds of its
//     own, such as non-negative times). It exists on some server to client structs
//     and serves tests and golden fixtures only: nothing in the server and no
//     receiver calls it.
//
// The Validate methods of server to client payloads serve tests, golden fixtures
// and receivers. The server must never use them as a gate on sending: a logic bug
// elsewhere would then turn into a message that is never sent, and the failure
// would be silent. For the same reason a Validate of a server to client payload
// holds only what the specification writes (a provider or model name that the
// operator configures is not restricted there).
//
// # Sealable fields
//
// A field of type Sealable is either the plaintext value or a Sealed wrapper
// (the #clavis relay encryption, 02 section 2.6). The helper sealableBody
// handles the fields whose plaintext is a plain body (chat and caption relay
// bodies, annotation bodies, file meta, geo position):
//
//   - the field must be present and not null, at most the limit of its type
//     (protocol.too_large above it) and valid UTF-8, and its JSON depth and token
//     count are bounded by one allocation-free scan before anything is decoded;
//   - a Sealed field is checked for the shape of the wrapper only (algorithm,
//     12-byte IV, ciphertext, kid) and relayed verbatim: the server cannot read
//     it, so the rules of the plaintext type do not apply and are enforced by
//     receivers after decrypting;
//   - a plaintext field must carry every member that the specification does not
//     mark optional, is decoded, checked by the Validate method of its type and
//     replaced by its canonical re-encoding (compact, no HTML escaping, unknown
//     members dropped, text normalised), which obeys the same byte limit, so that
//     what is relayed is exactly what was validated and a second pass changes
//     nothing;
//   - structural members (ids, targets, counts that feed quotas) stay plaintext
//     and are always validated.
//
// Two fields differ in what they do after the common front (plainOrSealed, the
// first three steps above). A whiteboard object is sanitised by sanitizeWbObject
// (closed set of types, reserved keys stripped, safe sources, bounded numbers)
// with its own structural limits. The stored annotation bodies replayed in
// room.joined are only checked for presence by Validate and for the wrapper and
// size by CheckInvariants, because they were validated when they were stored.
//
// # Where the limits live
//
// Every limit is an exported constant named <Scope><Thing>Max<Unit> (or Min, or
// MaxDefault for the default of a configurable maximum), so that it reaches the
// generated TypeScript under one name. A quantity that the specification defines
// once has one constant, even when several payloads share it (ChatTextMaxLen is
// the chat text of the relay body and of the DataChannel message). When the
// DataChannel and the relay really have different limits, there are two constants
// and a comment that cites both paragraphs (DCFrameMaxBytes and
// DefaultMessageMaxBytes). By file:
//
//   - envelope.go: envelope fields, JSON depth and token budgets, default message size;
//   - validate.go: identifier grammars, text normalisation, URL safety, Sealed;
//   - errors.go: the error code registry (the only codes a client ever sees);
//   - session.go, room.go, lobby.go, peer.go, moderation.go, webrtc.go: session,
//     room, membership, moderation and WebRTC relay payloads;
//   - chat.go, caption.go: chat and caption payloads (relay and room state);
//   - wb.go, annotate.go, file.go, player.go, geo.go: collaboration payloads;
//   - poll.go, breakout.go: poll and breakout payloads;
//   - ai.go: AI, translate and transcribe payloads;
//   - dc.go: DataChannel messages, framing constants and their limits (the server
//     never sees these messages: the structs exist so that the limits and the
//     validators are shared with the browser).
//
// Every integer that a Validate method range-checks (times, counts, sizes) is
// bounded by 2^53-1, the largest integer that JavaScript reads exactly. The
// Version counters of the whiteboard (uint64) are assigned by the hub, one step
// per mutation, and are not range-checked: a receiver reads them as numbers and
// they stay far below that bound.
package protocol
