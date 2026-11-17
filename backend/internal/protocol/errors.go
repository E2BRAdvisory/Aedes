package protocol

import (
	"errors"
	"fmt"
	"regexp"
)

// ErrorCode is a stable dotted "<domain>.<reason>" code. It is the single error
// registry of Aedes (02 section 2.9, R2): the same codes travel in WebSocket
// acks, session.error, ai.error and REST error bodies. Codes are never renamed.
// The one exception to the dotted shape is CodeInternal ("internal").
type ErrorCode string

// Transport tells where a code can appear on the wire.
type Transport uint8

// Transports of the registry (02 section 2.9 "Transport" column).
const (
	TransportWS   Transport = iota + 1 // signaling only
	TransportREST                      // HTTP API only
	TransportBoth                      // either
)

type codeInfo struct {
	code      ErrorCode
	transport Transport
}

// Wire error codes. One dotted registry for WS (ack.error, session.error, ai.error) and REST.
const (
	// Protocol-level failures of an inbound frame (02 section 2.8 stages 1-7).
	CodeProtocolBadJSON            ErrorCode = "protocol.bad_json"            // Not JSON / not an object / too deep.
	CodeProtocolInvalidEnvelope    ErrorCode = "protocol.invalid_envelope"    // Envelope fields missing or wrong type, bad id.
	CodeProtocolUnknownType        ErrorCode = "protocol.unknown_type"        // Type unknown for this direction.
	CodeProtocolInvalidPayload     ErrorCode = "protocol.invalid_payload"     // Payload failed schema/limits (Field points at it).
	CodeProtocolTooLarge           ErrorCode = "protocol.too_large"           // Message over the type size limit.
	CodeProtocolNotReady           ErrorCode = "protocol.not_ready"           // Message before handshake or in the wrong session state.
	CodeProtocolDuplicateHandshake ErrorCode = "protocol.duplicate_handshake" // Second session.hello/session.resume on a connection.
	CodeProtocolVersionUnsupported ErrorCode = "protocol.version_unsupported" // hello.protocol.major not supported.

	// REST API errors.
	CodeAPIBadRequest           ErrorCode = "api.bad_request"            // 400: malformed JSON body, bad query/path parameter.
	CodeAPIValidationFailed     ErrorCode = "api.validation_failed"      // 400/422: body failed schema or limits.
	CodeAPINotFound             ErrorCode = "api.not_found"              // 404: unknown route or resource.
	CodeAPIEndpointDisabled     ErrorCode = "api.endpoint_disabled"      // 403: endpoint turned off in config.
	CodeAPIPayloadTooLarge      ErrorCode = "api.payload_too_large"      // 413: request body over the route limit.
	CodeAPIUnsupportedMediaType ErrorCode = "api.unsupported_media_type" // 415: wrong Content-Type.

	// Authentication and authorization.
	CodeAuthTicketInvalid  ErrorCode = "auth.ticket_invalid"   // Connect ticket problems (also close 4001).
	CodeAuthUnauthorized   ErrorCode = "auth.unauthorized"     // Room policy requires authentication the session lacks; REST 401.
	CodeAuthTokenExpired   ErrorCode = "auth.token_expired"    //nolint:gosec // G101 false positive: an error code, not a credential
	CodeAuthInvalidAPIKey  ErrorCode = "auth.invalid_api_key"  //nolint:gosec // G101 false positive: an error code, not a credential
	CodeAuthForbidden      ErrorCode = "auth.forbidden"        // Role/ownership insufficient for the action.
	CodeAuthIPNotAllowed   ErrorCode = "auth.ip_not_allowed"   // 403: client IP outside the ipallow list.
	CodeAuthLoginFailed    ErrorCode = "auth.login_failed"     // 401: host-user login rejected.
	CodeAuthLoginBlocked   ErrorCode = "auth.login_blocked"    // 429: too many failed logins from this IP.
	CodeAuthRoomNotAllowed ErrorCode = "auth.room_not_allowed" // Authenticated identity is not allowed in this room.

	// Session lifecycle.
	CodeSessionResumeExpired ErrorCode = "session.resume_expired" // Resume grace expired.
	CodeSessionResumeUnknown ErrorCode = "session.resume_unknown" // Resume token unknown (server restarted or forged).
	CodeSessionSuperseded    ErrorCode = "session.superseded"     // Informational before close 4007.

	// Room membership and join policy.
	CodeRoomNotJoined        ErrorCode = "room.not_joined"         // Room-scoped message from a non-member.
	CodeRoomNotFound         ErrorCode = "room.not_found"          // 404: room does not exist / is not active.
	CodeRoomMismatch         ErrorCode = "room.mismatch"           // roomId differs from the session room.
	CodeRoomInvalidID        ErrorCode = "room.invalid_id"         // Room id grammar violated or reserved.
	CodeRoomAlreadyJoined    ErrorCode = "room.already_joined"     // room.join for the room the session is already in.
	CodeRoomLocked           ErrorCode = "room.locked"             // Password required or wrong.
	CodeRoomPasswordBlocked  ErrorCode = "room.password_blocked"   // Too many wrong passwords from this IP for this room.
	CodeRoomJoinLocked       ErrorCode = "room.join_locked"        // Join lock on.
	CodeRoomBanned           ErrorCode = "room.banned"             // Banned identity/clientUuid.
	CodeRoomFull             ErrorCode = "room.full"               // room.max_participants reached.
	CodeRoomTimeLimitReached ErrorCode = "room.time_limit_reached" // Room time limit elapsed.
	CodeRoomNameTaken        ErrorCode = "room.name_taken"         // Display name already used in the room.
	CodeRoomNotInLobby       ErrorCode = "room.not_in_lobby"       // Lobby action on a session not waiting.

	// Peers.
	CodePeerNotFound   ErrorCode = "peer.not_found"   // Target peer not a member of the same room.
	CodePeerSelfTarget ErrorCode = "peer.self_target" // Action targets the sender where forbidden.
	CodePeerNameLocked ErrorCode = "peer.name_locked" // Rename refused: name verified by OIDC/HOST_USERS.

	// Cross-cutting.
	CodeRateLimited     ErrorCode = "rate.limited"     // Bucket exhausted (RetryAfterMs).
	CodeFeatureDisabled ErrorCode = "feature.disabled" // Feature turned off in config.

	// Polls.
	CodePollNotFound         ErrorCode = "poll.not_found"         // Unknown poll.
	CodePollClosed           ErrorCode = "poll.closed"            // Poll already closed.
	CodePollLimitReached     ErrorCode = "poll.limit_reached"     // Per-room poll quota reached.
	CodePollInvalidOptions   ErrorCode = "poll.invalid_options"   // Option count out of range.
	CodePollQuestionRequired ErrorCode = "poll.question_required" // Empty question.
	CodePollInvalidOption    ErrorCode = "poll.invalid_option"    // Option index out of range / empty option.

	// Breakout rooms.
	CodeBreakoutAlreadyOpen      ErrorCode = "breakout.already_open"       // Breakout already open.
	CodeBreakoutNotOpen          ErrorCode = "breakout.not_open"           // No breakout open.
	CodeBreakoutNested           ErrorCode = "breakout.nested"             // Breakout inside a breakout.
	CodeBreakoutRoomNotFound     ErrorCode = "breakout.room_not_found"     // Unknown breakout room.
	CodeBreakoutReturnNotAllowed ErrorCode = "breakout.return_not_allowed" // Return to main refused.
	CodeBreakoutPresenterPresent ErrorCode = "breakout.presenter_present"  // A presenter is already in the sub-room.
	CodeBreakoutNoPresenter      ErrorCode = "breakout.no_presenter"       // No presenter in the sub-room.
	CodeBreakoutHelpPending      ErrorCode = "breakout.help_pending"       // Help request already pending.
	CodeBreakoutTicketInvalid    ErrorCode = "breakout.ticket_invalid"     // Breakout join ticket invalid.
	CodeBreakoutMessageRequired  ErrorCode = "breakout.message_required"   // Broadcast message empty.

	// Whiteboard.
	CodeWBLocked          ErrorCode = "wb.locked"           // Whiteboard locked.
	CodeWBObjectLimit     ErrorCode = "wb.object_limit"     // Object quota reached.
	CodeWBTooLarge        ErrorCode = "wb.too_large"        // Object over 512 KiB or room total over 16 MiB.
	CodeWBNotFound        ErrorCode = "wb.not_found"        // Unknown object.
	CodeWBPointerDisabled ErrorCode = "wb.pointer_disabled" // Pointer sharing off.

	// Screen annotations.
	CodeAnnotateNotSharing   ErrorCode = "annotate.not_sharing"   // Target is not sharing a screen.
	CodeAnnotateForbidden    ErrorCode = "annotate.forbidden"     // Annotation not permitted for this peer.
	CodeAnnotateLimitReached ErrorCode = "annotate.limit_reached" // Annotation quota reached.
	CodeAnnotateExists       ErrorCode = "annotate.exists"        // Annotation id already used.
	CodeAnnotateNotFound     ErrorCode = "annotate.not_found"     // Unknown annotation.

	// File metadata, shared player, geolocation.
	CodeFileInvalidName     ErrorCode = "file.invalid_name"      // File name rejected.
	CodeFileTooLarge        ErrorCode = "file.too_large"         // File over the limit.
	CodePlayerInvalidURL    ErrorCode = "player.invalid_url"     // Shared player URL rejected.
	CodeGeoNoPendingRequest ErrorCode = "geo.no_pending_request" // Grant/deny without a matching request.

	// AI gateway (03).
	CodeAIDisabled                 ErrorCode = "ai.disabled"                    // AI off globally.
	CodeAICapabilityDisabled       ErrorCode = "ai.capability_disabled"         // Requested capability off.
	CodeAIProviderUnknown          ErrorCode = "ai.provider_unknown"            // Provider id not configured / not allowed for this use.
	CodeAIModelNotAllowed          ErrorCode = "ai.model_not_allowed"           // Model not in the provider allowlist.
	CodeAIRoleNotAllowed           ErrorCode = "ai.role_not_allowed"            // Capability restricted to presenter-level roles, or forbidden message role.
	CodeAIFieldNotAllowed          ErrorCode = "ai.field_not_allowed"           // Request carries a field the policy forbids.
	CodeAIBYOKDisabled             ErrorCode = "ai.byok_disabled"               // BYOK off (403).
	CodeAIBYOKURLRejected          ErrorCode = "ai.byok_url_rejected"           // BYOK base URL rejected by the URL/SSRF guard (400).
	CodeAIBYOKInvalidKey           ErrorCode = "ai.byok_invalid_key"            // BYOK key malformed (400).
	CodeAIQuotaExceeded            ErrorCode = "ai.quota_exceeded"              // AI concurrency cap reached.
	CodeAIBudgetExceeded           ErrorCode = "ai.budget_exceeded"             // Room hourly output-token budget exhausted.
	CodeAIUpstreamUnavailable      ErrorCode = "ai.upstream_unavailable"        // Upstream unreachable or 5xx.
	CodeAIUpstreamUnauthorized     ErrorCode = "ai.upstream_unauthorized"       // Upstream rejected the credentials.
	CodeAIUpstreamRejected         ErrorCode = "ai.upstream_rejected"           // Upstream rejected the request.
	CodeAIUpstreamRateLimited      ErrorCode = "ai.upstream_rate_limited"       // Upstream 429.
	CodeAIUpstreamTimeout          ErrorCode = "ai.upstream_timeout"            // Upstream timed out.
	CodeAIUpstreamRedirect         ErrorCode = "ai.upstream_redirect"           // Upstream answered with a redirect.
	CodeAIUpstreamResponseTooLarge ErrorCode = "ai.upstream_response_too_large" // Upstream response over the limit.
	CodeAIUpstreamBadResponse      ErrorCode = "ai.upstream_bad_response"       // Upstream response not understood.
	CodeAIContentRejected          ErrorCode = "ai.content_rejected"            // Upstream content filter refused.
	CodeAICancelled                ErrorCode = "ai.cancelled"                   // Stream cancelled.

	// Translation and transcription.
	CodeTranslateDisabled            ErrorCode = "translate.disabled"             // Translation off.
	CodeTranslateUnsupportedLanguage ErrorCode = "translate.unsupported_language" // Unsupported targetLanguage.
	CodeTranslateEmpty               ErrorCode = "translate.empty"                // Empty text.
	CodeTranscribeDisabled           ErrorCode = "transcribe.disabled"            // Transcription off.
	CodeTranscribeBadAudio           ErrorCode = "transcribe.bad_audio"           // Audio rejected.

	// GIF proxy, TURN, Slack, Mattermost.
	CodeGIFDisabled              ErrorCode = "gif.disabled"               // GIF search off (503).
	CodeGIFUpstreamError         ErrorCode = "gif.upstream_error"         // Upstream GIF provider failed (502).
	CodeTurnDisabled             ErrorCode = "turn.disabled"              // No TURN configured.
	CodeSlackSignatureInvalid    ErrorCode = "slack.signature_invalid"    // Slack signature/timestamp check failed (401).
	CodeMattermostTokenInvalid   ErrorCode = "mattermost.token_invalid"   // Mattermost token invalid (401).
	CodeMattermostCommandUnknown ErrorCode = "mattermost.command_unknown" // Unknown sub-command.

	// Server state.
	CodeServerBusy         ErrorCode = "server.busy"          // Hub inbox full (Submit timed out).
	CodeServerShuttingDown ErrorCode = "server.shutting_down" // Request refused during drain.
	CodeServerUnavailable  ErrorCode = "server.unavailable"   // 503: dependency unavailable / not ready.
	CodeInternal           ErrorCode = "internal"             // Unexpected; details only in server logs.

	// Client-only codes: produced by the frontend ack tracker, never on the wire.
	CodeClientTimeout      ErrorCode = "client.timeout"      // Ack timeout, produced by the client only.
	CodeClientDisconnected ErrorCode = "client.disconnected" // Connection lost before the ack, produced by the client only.
)

// wireCodes lists every wire code once, in registry order.
var wireCodes = [...]codeInfo{
	{CodeProtocolBadJSON, TransportWS},
	{CodeProtocolInvalidEnvelope, TransportWS},
	{CodeProtocolUnknownType, TransportWS},
	{CodeProtocolInvalidPayload, TransportWS},
	{CodeProtocolTooLarge, TransportWS},
	{CodeProtocolNotReady, TransportWS},
	{CodeProtocolDuplicateHandshake, TransportWS},
	{CodeProtocolVersionUnsupported, TransportWS},
	{CodeAPIBadRequest, TransportREST},
	{CodeAPIValidationFailed, TransportREST},
	{CodeAPINotFound, TransportREST},
	{CodeAPIEndpointDisabled, TransportREST},
	{CodeAPIPayloadTooLarge, TransportREST},
	{CodeAPIUnsupportedMediaType, TransportREST},
	{CodeAuthTicketInvalid, TransportWS},
	{CodeAuthUnauthorized, TransportBoth},
	{CodeAuthTokenExpired, TransportREST},
	{CodeAuthInvalidAPIKey, TransportREST},
	{CodeAuthForbidden, TransportBoth},
	{CodeAuthIPNotAllowed, TransportREST},
	{CodeAuthLoginFailed, TransportREST},
	{CodeAuthLoginBlocked, TransportREST},
	{CodeAuthRoomNotAllowed, TransportBoth},
	{CodeSessionResumeExpired, TransportWS},
	{CodeSessionResumeUnknown, TransportWS},
	{CodeSessionSuperseded, TransportWS},
	{CodeRoomNotJoined, TransportBoth},
	{CodeRoomNotFound, TransportREST},
	{CodeRoomMismatch, TransportWS},
	{CodeRoomInvalidID, TransportBoth},
	{CodeRoomAlreadyJoined, TransportWS},
	{CodeRoomLocked, TransportWS},
	{CodeRoomPasswordBlocked, TransportWS},
	{CodeRoomJoinLocked, TransportWS},
	{CodeRoomBanned, TransportWS},
	{CodeRoomFull, TransportWS},
	{CodeRoomTimeLimitReached, TransportWS},
	{CodeRoomNameTaken, TransportWS},
	{CodeRoomNotInLobby, TransportWS},
	{CodePeerNotFound, TransportWS},
	{CodePeerSelfTarget, TransportWS},
	{CodePeerNameLocked, TransportWS},
	{CodeRateLimited, TransportBoth},
	{CodeFeatureDisabled, TransportBoth},
	{CodePollNotFound, TransportWS},
	{CodePollClosed, TransportWS},
	{CodePollLimitReached, TransportWS},
	{CodePollInvalidOptions, TransportWS},
	{CodePollQuestionRequired, TransportWS},
	{CodePollInvalidOption, TransportWS},
	{CodeBreakoutAlreadyOpen, TransportWS},
	{CodeBreakoutNotOpen, TransportWS},
	{CodeBreakoutNested, TransportWS},
	{CodeBreakoutRoomNotFound, TransportWS},
	{CodeBreakoutReturnNotAllowed, TransportWS},
	{CodeBreakoutPresenterPresent, TransportWS},
	{CodeBreakoutNoPresenter, TransportWS},
	{CodeBreakoutHelpPending, TransportWS},
	{CodeBreakoutTicketInvalid, TransportWS},
	{CodeBreakoutMessageRequired, TransportWS},
	{CodeWBLocked, TransportWS},
	{CodeWBObjectLimit, TransportWS},
	{CodeWBTooLarge, TransportWS},
	{CodeWBNotFound, TransportWS},
	{CodeWBPointerDisabled, TransportWS},
	{CodeAnnotateNotSharing, TransportWS},
	{CodeAnnotateForbidden, TransportWS},
	{CodeAnnotateLimitReached, TransportWS},
	{CodeAnnotateExists, TransportWS},
	{CodeAnnotateNotFound, TransportWS},
	{CodeFileInvalidName, TransportWS},
	{CodeFileTooLarge, TransportWS},
	{CodePlayerInvalidURL, TransportWS},
	{CodeGeoNoPendingRequest, TransportWS},
	{CodeAIDisabled, TransportBoth},
	{CodeAICapabilityDisabled, TransportBoth},
	{CodeAIProviderUnknown, TransportBoth},
	{CodeAIModelNotAllowed, TransportBoth},
	{CodeAIRoleNotAllowed, TransportBoth},
	{CodeAIFieldNotAllowed, TransportBoth},
	{CodeAIBYOKDisabled, TransportREST},
	{CodeAIBYOKURLRejected, TransportREST},
	{CodeAIBYOKInvalidKey, TransportREST},
	{CodeAIQuotaExceeded, TransportBoth},
	{CodeAIBudgetExceeded, TransportBoth},
	{CodeAIUpstreamUnavailable, TransportBoth},
	{CodeAIUpstreamUnauthorized, TransportBoth},
	{CodeAIUpstreamRejected, TransportBoth},
	{CodeAIUpstreamRateLimited, TransportBoth},
	{CodeAIUpstreamTimeout, TransportBoth},
	{CodeAIUpstreamRedirect, TransportBoth},
	{CodeAIUpstreamResponseTooLarge, TransportBoth},
	{CodeAIUpstreamBadResponse, TransportBoth},
	{CodeAIContentRejected, TransportBoth},
	{CodeAICancelled, TransportBoth},
	{CodeTranslateDisabled, TransportBoth},
	{CodeTranslateUnsupportedLanguage, TransportBoth},
	{CodeTranslateEmpty, TransportBoth},
	{CodeTranscribeDisabled, TransportBoth},
	{CodeTranscribeBadAudio, TransportBoth},
	{CodeGIFDisabled, TransportREST},
	{CodeGIFUpstreamError, TransportREST},
	{CodeTurnDisabled, TransportREST},
	{CodeSlackSignatureInvalid, TransportREST},
	{CodeMattermostTokenInvalid, TransportREST},
	{CodeMattermostCommandUnknown, TransportREST},
	{CodeServerBusy, TransportWS},
	{CodeServerShuttingDown, TransportBoth},
	{CodeServerUnavailable, TransportREST},
	{CodeInternal, TransportBoth},
}

// errorCodePattern is the shape every wire code must have, except CodeInternal.
const errorCodePattern = `^[a-z]+(\.[a-z_]+)+$`

var errorCodeRE = regexp.MustCompile(errorCodePattern)

var codeTransport = func() map[ErrorCode]Transport {
	m := make(map[ErrorCode]Transport, len(wireCodes))
	for _, ci := range wireCodes {
		m[ci.code] = ci.transport
	}
	return m
}()

// ErrorCodes returns every wire code in registry order. The result is a fresh
// slice; it equals the OpenAPI ErrorCode enum and excludes the client-only codes.
func ErrorCodes() []ErrorCode {
	out := make([]ErrorCode, len(wireCodes))
	for i, ci := range wireCodes {
		out[i] = ci.code
	}
	return out
}

// ClientOnlyErrorCodes returns the codes produced by the frontend only.
func ClientOnlyErrorCodes() []ErrorCode {
	return []ErrorCode{CodeClientTimeout, CodeClientDisconnected}
}

// Valid reports whether c is a registered wire code.
func (c ErrorCode) Valid() bool {
	_, ok := codeTransport[c]
	return ok
}

// Transport returns where c may appear; the zero value means c is not a wire code.
func (c ErrorCode) Transport() Transport { return codeTransport[c] }

// WellFormed reports whether c has the registry shape (dotted lowercase, or "internal").
func (c ErrorCode) WellFormed() bool {
	return c == CodeInternal || errorCodeRE.MatchString(string(c))
}

// ErrorBody is the error object of acks, session.error and REST bodies.
type ErrorBody struct {
	Code         ErrorCode `json:"code"`
	Message      string    `json:"message"`                // English, safe for logs; the UI maps Code to i18n
	RetryAfterMs int64     `json:"retryAfterMs,omitempty"` // rate.limited, room.password_blocked
	Field        string    `json:"field,omitempty"`        // JSON pointer of the offending field, e.g. "/payload/options/3"
}

// SessionError is the payload of session.error (S to C push).
type SessionError struct {
	ErrorBody
	RefID   string      `json:"refId,omitempty"`   // envelope id that caused it, if known
	RefType MessageType `json:"refType,omitempty"` // type of that envelope
	Fatal   bool        `json:"fatal"`             // true: a close frame follows
}

// DenyReason is the reason of room.denied (02 section 5.3.2).
type DenyReason string

// Room denial reasons: the MiroTalk-compatible set plus DenyInvalidRoom.
const (
	DenyUnauthorized     DenyReason = "unauthorized"
	DenyNotAllowed       DenyReason = "not_allowed"
	DenyLocked           DenyReason = "locked"
	DenyJoinLocked       DenyReason = "join_locked"
	DenyBanned           DenyReason = "banned"
	DenyFull             DenyReason = "full"
	DenyTimeLimitReached DenyReason = "time_limit_reached"
	DenyInvalidRoom      DenyReason = "invalid_room" // added by Aedes
)

// DenyReasons returns every denial reason.
func DenyReasons() []DenyReason {
	return []DenyReason{
		DenyUnauthorized, DenyNotAllowed, DenyLocked, DenyJoinLocked,
		DenyBanned, DenyFull, DenyTimeLimitReached, DenyInvalidRoom,
	}
}

// Valid reports whether r is a known denial reason.
func (r DenyReason) Valid() bool {
	for _, k := range DenyReasons() {
		if r == k {
			return true
		}
	}
	return false
}

// CloseCode is a WebSocket close status (02 section 1.8). Application codes
// live in 4000-4999 (RFC 6455 section 7.4.2); 1006 is never sent and therefore
// has no constant. The type is a plain int so it converts to websocket.StatusCode.
type CloseCode int

// Close codes of 02 section 1.8.
const (
	CloseNormal             CloseCode = 1000
	CloseGoingAway          CloseCode = 1001
	ClosePolicyViolation    CloseCode = 1008 // reserved
	CloseMessageTooBig      CloseCode = 1009
	CloseInternalError      CloseCode = 1011
	CloseProtocolError      CloseCode = 4000
	CloseAuthFailed         CloseCode = 4001
	CloseHandshakeTimeout   CloseCode = 4002
	CloseUnsupportedVersion CloseCode = 4003
	CloseKicked             CloseCode = 4004
	CloseBanned             CloseCode = 4005
	CloseRoomClosed         CloseCode = 4006
	CloseSuperseded         CloseCode = 4007
	CloseSlowConsumer       CloseCode = 4008
	CloseAbuse              CloseCode = 4009
	CloseServerShutdown     CloseCode = 4010
	CloseSessionExpired     CloseCode = 4011
	CloseIdleTimeout        CloseCode = 4012
	CloseHeartbeatTimeout   CloseCode = 4013 // sent by the client
	CloseRoomChanged        CloseCode = 4014 // reserved
)

var closeNames = map[CloseCode]string{
	CloseNormal:             "normal",
	CloseGoingAway:          "going_away",
	ClosePolicyViolation:    "policy_violation",
	CloseMessageTooBig:      "message_too_big",
	CloseInternalError:      "internal_error",
	CloseProtocolError:      "protocol_error",
	CloseAuthFailed:         "auth_failed",
	CloseHandshakeTimeout:   "handshake_timeout",
	CloseUnsupportedVersion: "unsupported_version",
	CloseKicked:             "kicked",
	CloseBanned:             "banned",
	CloseRoomClosed:         "room_closed",
	CloseSuperseded:         "superseded",
	CloseSlowConsumer:       "slow_consumer",
	CloseAbuse:              "abuse",
	CloseServerShutdown:     "server_shutdown",
	CloseSessionExpired:     "session_expired",
	CloseIdleTimeout:        "idle_timeout",
	CloseHeartbeatTimeout:   "heartbeat_timeout",
	CloseRoomChanged:        "room_changed",
}

// CloseCodes returns every defined close code in ascending order.
func CloseCodes() []CloseCode {
	return []CloseCode{
		CloseNormal, CloseGoingAway, ClosePolicyViolation, CloseMessageTooBig, CloseInternalError,
		CloseProtocolError, CloseAuthFailed, CloseHandshakeTimeout, CloseUnsupportedVersion,
		CloseKicked, CloseBanned, CloseRoomClosed, CloseSuperseded, CloseSlowConsumer, CloseAbuse,
		CloseServerShutdown, CloseSessionExpired, CloseIdleTimeout, CloseHeartbeatTimeout, CloseRoomChanged,
	}
}

// Name returns the spec name of the code ("slow_consumer"), or "" if unknown.
func (c CloseCode) Name() string { return closeNames[c] }

// String implements fmt.Stringer.
func (c CloseCode) String() string {
	if n, ok := closeNames[c]; ok {
		return fmt.Sprintf("%d %s", int(c), n)
	}
	return fmt.Sprintf("%d", int(c))
}

// CodedError is a Go error that carries a registry code. Decoders and
// validators return it; callers translate it with BodyOf. The type is not
// part of the wire contract.
type CodedError struct {
	Code         ErrorCode
	Message      string
	Field        string
	RetryAfterMs int64
}

// NewError builds a CodedError. The message must be English and must not echo
// untrusted input verbatim.
func NewError(code ErrorCode, field, message string) *CodedError {
	return &CodedError{Code: code, Message: message, Field: field}
}

// Error implements error.
func (e *CodedError) Error() string {
	if e.Field != "" {
		return string(e.Code) + ": " + e.Message + " (" + e.Field + ")"
	}
	return string(e.Code) + ": " + e.Message
}

// Body converts the error to its wire form.
func (e *CodedError) Body() ErrorBody {
	return ErrorBody{Code: e.Code, Message: e.Message, RetryAfterMs: e.RetryAfterMs, Field: e.Field}
}

// WithCode returns err re-coded to code, keeping message and field. A nil or
// non-coded err is returned unchanged.
func WithCode(err error, code ErrorCode) error {
	var ce *CodedError
	if !errors.As(err, &ce) {
		return err
	}
	c := *ce
	c.Code = code
	return &c
}

// CodeOf returns the registry code of err, or CodeInternal when err carries none.
func CodeOf(err error) ErrorCode {
	var ce *CodedError
	if errors.As(err, &ce) {
		return ce.Code
	}
	return CodeInternal
}

// BodyOf converts any error to a wire ErrorBody. Errors without a code become
// CodeInternal with a fixed message: internal details never reach the client.
func BodyOf(err error) ErrorBody {
	var ce *CodedError
	if errors.As(err, &ce) {
		return ce.Body()
	}
	return ErrorBody{Code: CodeInternal, Message: "internal error"}
}
