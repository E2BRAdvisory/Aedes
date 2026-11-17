// Package api exposes the REST surface (/api/v1/*) on top of room, auth and ai.
// This file is the REST error model: the one table from registry code to HTTP
// status and the writers every handler uses. The package never imports
// internal/httpserver (D-09): the request id and the client address reach it
// through the context, via internal/logging.
package api

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// RESTError is the flat error body of every non-2xx JSON response ([01] 6.1,
// [04] schema Error). Error is the deprecated MiroTalk-era mirror of Message,
// present only on the legacy routes /api/v1/{stats,token,meetings,meeting,join,
// activeRooms} (schema LegacyError, see WithLegacyError).
type RESTError struct {
	Code      protocol.ErrorCode `json:"code"`
	Message   string             `json:"message"`
	Details   map[string]any     `json:"details,omitempty"`
	RequestID string             `json:"requestId"`
	Error     string             `json:"error,omitempty"`
}

const (
	// internalMessage is the only message an `internal` error ever carries.
	internalMessage = "internal error"
	// MaxMessageLen is the maxLength of Error.message in [04].
	MaxMessageLen = 500
)

// statusByCode is the single mapping from registry code to HTTP status. It is
// total over protocol.ErrorCodes() (TestErrorMappingIsTotal). The statuses of
// [01] 6.1 and the upstream mapping of [03] 3.x are normative; the codes the
// spec leaves open (WS-only codes, which only ever reach a REST body if a
// handler forwards them) follow the same families: 400 malformed, 401 missing
// or bad credentials, 403 policy, 404 unknown, 409 state conflict, 413 size,
// 415 media type, 422 semantically invalid, 429 throttled, 5xx server side.
var statusByCode = map[protocol.ErrorCode]int{
	// Protocol-level failures of an inbound frame.
	protocol.CodeProtocolBadJSON:            http.StatusBadRequest,
	protocol.CodeProtocolInvalidEnvelope:    http.StatusBadRequest,
	protocol.CodeProtocolUnknownType:        http.StatusBadRequest,
	protocol.CodeProtocolInvalidPayload:     http.StatusBadRequest,
	protocol.CodeProtocolTooLarge:           http.StatusRequestEntityTooLarge,
	protocol.CodeProtocolNotReady:           http.StatusConflict,
	protocol.CodeProtocolDuplicateHandshake: http.StatusConflict,
	protocol.CodeProtocolVersionUnsupported: http.StatusBadRequest,

	// REST API.
	protocol.CodeAPIBadRequest:           http.StatusBadRequest,
	protocol.CodeAPIValidationFailed:     http.StatusUnprocessableEntity, // [04] ValidationFailed
	protocol.CodeAPINotFound:             http.StatusNotFound,
	protocol.CodeAPIEndpointDisabled:     http.StatusForbidden,
	protocol.CodeAPIPayloadTooLarge:      http.StatusRequestEntityTooLarge,
	protocol.CodeAPIUnsupportedMediaType: http.StatusUnsupportedMediaType,

	// Authentication and authorization.
	protocol.CodeAuthTicketInvalid:  http.StatusUnauthorized,
	protocol.CodeAuthUnauthorized:   http.StatusUnauthorized,
	protocol.CodeAuthTokenExpired:   http.StatusUnauthorized,
	protocol.CodeAuthInvalidAPIKey:  http.StatusUnauthorized,
	protocol.CodeAuthForbidden:      http.StatusForbidden,
	protocol.CodeAuthIPNotAllowed:   http.StatusForbidden,
	protocol.CodeAuthLoginFailed:    http.StatusUnauthorized,
	protocol.CodeAuthLoginBlocked:   http.StatusTooManyRequests,
	protocol.CodeAuthRoomNotAllowed: http.StatusForbidden,

	// Session lifecycle.
	protocol.CodeSessionResumeExpired: http.StatusGone,
	protocol.CodeSessionResumeUnknown: http.StatusNotFound,
	protocol.CodeSessionSuperseded:    http.StatusConflict,

	// Room membership and join policy.
	protocol.CodeRoomNotJoined:        http.StatusForbidden, // [01] 6.1: apiToken of a peer no longer a member
	protocol.CodeRoomNotFound:         http.StatusNotFound,
	protocol.CodeRoomMismatch:         http.StatusConflict,
	protocol.CodeRoomInvalidID:        http.StatusBadRequest,
	protocol.CodeRoomAlreadyJoined:    http.StatusConflict,
	protocol.CodeRoomLocked:           http.StatusForbidden,
	protocol.CodeRoomPasswordBlocked:  http.StatusTooManyRequests,
	protocol.CodeRoomJoinLocked:       http.StatusForbidden,
	protocol.CodeRoomBanned:           http.StatusForbidden,
	protocol.CodeRoomFull:             http.StatusForbidden,
	protocol.CodeRoomTimeLimitReached: http.StatusForbidden,
	protocol.CodeRoomNameTaken:        http.StatusConflict,
	protocol.CodeRoomNotInLobby:       http.StatusConflict,

	// Peers.
	protocol.CodePeerNotFound:   http.StatusNotFound,
	protocol.CodePeerSelfTarget: http.StatusBadRequest,
	protocol.CodePeerNameLocked: http.StatusForbidden,

	// Cross-cutting.
	protocol.CodeRateLimited:     http.StatusTooManyRequests,
	protocol.CodeFeatureDisabled: http.StatusServiceUnavailable, // [04] ServiceUnavailable

	// Polls.
	protocol.CodePollNotFound:         http.StatusNotFound,
	protocol.CodePollClosed:           http.StatusConflict,
	protocol.CodePollLimitReached:     http.StatusConflict,
	protocol.CodePollInvalidOptions:   http.StatusUnprocessableEntity,
	protocol.CodePollQuestionRequired: http.StatusUnprocessableEntity,
	protocol.CodePollInvalidOption:    http.StatusUnprocessableEntity,

	// Breakout rooms.
	protocol.CodeBreakoutAlreadyOpen:      http.StatusConflict,
	protocol.CodeBreakoutNotOpen:          http.StatusConflict,
	protocol.CodeBreakoutNested:           http.StatusConflict,
	protocol.CodeBreakoutRoomNotFound:     http.StatusNotFound,
	protocol.CodeBreakoutReturnNotAllowed: http.StatusForbidden,
	protocol.CodeBreakoutPresenterPresent: http.StatusConflict,
	protocol.CodeBreakoutNoPresenter:      http.StatusConflict,
	protocol.CodeBreakoutHelpPending:      http.StatusConflict,
	protocol.CodeBreakoutTicketInvalid:    http.StatusUnauthorized,
	protocol.CodeBreakoutMessageRequired:  http.StatusUnprocessableEntity,

	// Whiteboard.
	protocol.CodeWBLocked:          http.StatusForbidden,
	protocol.CodeWBObjectLimit:     http.StatusConflict,
	protocol.CodeWBTooLarge:        http.StatusRequestEntityTooLarge,
	protocol.CodeWBNotFound:        http.StatusNotFound,
	protocol.CodeWBPointerDisabled: http.StatusForbidden,

	// Screen annotations.
	protocol.CodeAnnotateNotSharing:   http.StatusConflict,
	protocol.CodeAnnotateForbidden:    http.StatusForbidden,
	protocol.CodeAnnotateLimitReached: http.StatusConflict,
	protocol.CodeAnnotateExists:       http.StatusConflict,
	protocol.CodeAnnotateNotFound:     http.StatusNotFound,

	// File metadata, shared player, geolocation.
	protocol.CodeFileInvalidName:     http.StatusBadRequest,
	protocol.CodeFileTooLarge:        http.StatusRequestEntityTooLarge,
	protocol.CodePlayerInvalidURL:    http.StatusBadRequest,
	protocol.CodeGeoNoPendingRequest: http.StatusConflict,

	// AI gateway ([03] upstream error mapping).
	protocol.CodeAIDisabled:                 http.StatusServiceUnavailable,
	protocol.CodeAICapabilityDisabled:       http.StatusServiceUnavailable,
	protocol.CodeAIProviderUnknown:          http.StatusNotFound, // [04] NotFound example
	protocol.CodeAIModelNotAllowed:          http.StatusUnprocessableEntity,
	protocol.CodeAIRoleNotAllowed:           http.StatusForbidden, // 422 for a forbidden message role: WithStatus
	protocol.CodeAIFieldNotAllowed:          http.StatusUnprocessableEntity,
	protocol.CodeAIBYOKDisabled:             http.StatusForbidden,
	protocol.CodeAIBYOKURLRejected:          http.StatusBadRequest,
	protocol.CodeAIBYOKInvalidKey:           http.StatusBadRequest,
	protocol.CodeAIQuotaExceeded:            http.StatusTooManyRequests,
	protocol.CodeAIBudgetExceeded:           http.StatusTooManyRequests,
	protocol.CodeAIUpstreamUnavailable:      http.StatusBadGateway,
	protocol.CodeAIUpstreamUnauthorized:     http.StatusBadGateway, // never 401: it would look like an Aedes session failure
	protocol.CodeAIUpstreamRejected:         http.StatusUnprocessableEntity,
	protocol.CodeAIUpstreamRateLimited:      http.StatusTooManyRequests,
	protocol.CodeAIUpstreamTimeout:          http.StatusGatewayTimeout,
	protocol.CodeAIUpstreamRedirect:         http.StatusBadGateway,
	protocol.CodeAIUpstreamResponseTooLarge: http.StatusBadGateway,
	protocol.CodeAIUpstreamBadResponse:      http.StatusBadGateway,
	protocol.CodeAIContentRejected:          http.StatusUnprocessableEntity,
	protocol.CodeAICancelled:                http.StatusConflict,

	// Translation and transcription.
	protocol.CodeTranslateDisabled:            http.StatusServiceUnavailable,
	protocol.CodeTranslateUnsupportedLanguage: http.StatusUnprocessableEntity, // [04] ValidationFailed example
	protocol.CodeTranslateEmpty:               http.StatusUnprocessableEntity,
	protocol.CodeTranscribeDisabled:           http.StatusServiceUnavailable,
	protocol.CodeTranscribeBadAudio:           http.StatusUnsupportedMediaType, // [03] 415

	// GIF proxy, TURN, Slack, Mattermost.
	protocol.CodeGIFDisabled:              http.StatusServiceUnavailable,
	protocol.CodeGIFUpstreamError:         http.StatusBadGateway,
	protocol.CodeTurnDisabled:             http.StatusServiceUnavailable, // [04] ServiceUnavailable
	protocol.CodeSlackSignatureInvalid:    http.StatusUnauthorized,
	protocol.CodeMattermostTokenInvalid:   http.StatusUnauthorized,
	protocol.CodeMattermostCommandUnknown: http.StatusBadRequest,

	// Server state.
	protocol.CodeServerBusy:         http.StatusServiceUnavailable,
	protocol.CodeServerShuttingDown: http.StatusServiceUnavailable,
	protocol.CodeServerUnavailable:  http.StatusServiceUnavailable,
	protocol.CodeInternal:           http.StatusInternalServerError,
}

// StatusOf returns the HTTP status of a registry code. A code that is not in
// the registry has no status of its own and maps to 500, the status of
// `internal`, which is what WriteError then emits for it.
func StatusOf(code protocol.ErrorCode) int {
	if s, ok := statusByCode[code]; ok {
		return s
	}
	return http.StatusInternalServerError
}

// ErrorOption adjusts WriteError.
type ErrorOption func(*errorOptions)

type errorOptions struct {
	legacy     bool
	status     int
	retryAfter time.Duration
}

// WithRetryAfter sets the Retry-After header (whole seconds, rounded up) and
// details.retryAfterMs. WriteError never adds either on its own for rate.limited.
func WithRetryAfter(d time.Duration) ErrorOption {
	return func(o *errorOptions) {
		if d > 0 {
			o.retryAfter = d
		}
	}
}

// WithLegacyError adds the deprecated `error` mirror of `message`. Use it only
// on /api/v1/{stats,token,meetings,meeting,join,activeRooms} (R2). It is added
// automatically there (logging.IsLegacyAPIPath); the option forces it elsewhere.
func WithLegacyError() ErrorOption { return func(o *errorOptions) { o.legacy = true } }

// WithStatus overrides the status of the table, for the few places where one
// code has two statuses in the spec (ai.role_not_allowed: 403 for a capability
// restricted to presenters, 422 for a forbidden message role). status must be a
// 4xx or 5xx; anything else is ignored.
func WithStatus(status int) ErrorOption {
	return func(o *errorOptions) {
		if status >= 400 && status <= 599 {
			o.status = status
		}
	}
}

// WriteError answers with the flat error body {code, message, details?,
// requestId}. status comes from the table (StatusOf); headers already set on w
// (Retry-After, RateLimit-*) are kept; the header must not have been written.
//
// It never lets an internal message out: a code that is not in the registry,
// or `internal` itself, is sent as `internal` with the fixed message "internal
// error" and no details; any other message is scrubbed of credentials (the
// logging redaction rules) and cut to MaxMessageLen. The message must be a
// fixed English text written by the handler, not an error's text.
func WriteError(w http.ResponseWriter, r *http.Request, code protocol.ErrorCode, msg string, details map[string]any, opts ...ErrorOption) {
	var o errorOptions
	for _, opt := range opts {
		opt(&o)
	}
	if !code.Valid() {
		code = protocol.CodeInternal
	}
	status := StatusOf(code)
	if o.status != 0 && code != protocol.CodeInternal {
		status = o.status
	}
	switch {
	case code == protocol.CodeInternal:
		msg, details = internalMessage, nil
	case msg == "":
		msg = http.StatusText(status)
	default:
		msg = clipMessage(logging.ScrubString(msg))
	}

	if o.retryAfter > 0 {
		ms := max(o.retryAfter.Milliseconds(), 1)
		cp := make(map[string]any, len(details)+1) // never mutate the caller's map
		for k, v := range details {
			cp[k] = v
		}
		cp["retryAfterMs"] = ms
		details = cp
		w.Header().Set("Retry-After", strconv.FormatInt((ms+999)/1000, 10))
	}
	body := RESTError{Code: code, Message: msg, Details: details, RequestID: requestID(w, r)}
	if o.legacy || logging.IsLegacyAPIPath(r.URL.Path) {
		body.Error = msg
	}
	raw, err := json.Marshal(body)
	if err != nil { // details held something unencodable: answer without them
		body.Details = nil
		if raw, err = json.Marshal(body); err != nil {
			raw = []byte(`{"code":"internal","message":"internal error","requestId":""}`)
			status = http.StatusInternalServerError
		}
	}

	h := w.Header()
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	if status == http.StatusUnauthorized && h.Get("WWW-Authenticate") == "" {
		h.Set("WWW-Authenticate", "Bearer")
	}
	w.WriteHeader(status)
	_, _ = w.Write(append(raw, '\n')) // a failed write means the client is gone
}

// WriteErrorFrom answers for err, which a handler or a domain call returned.
// A *protocol.CodedError keeps its code and message (its Field becomes
// details.field, its RetryAfterMs details.retryAfterMs plus the Retry-After
// header); an oversized body (*http.MaxBytesError) is api.payload_too_large;
// anything else is logged to logger (nil means slog.Default) with the request
// attributes and answered as `internal` with the fixed message: the text of err
// never reaches the client. Pass the redacting logger of internal/logging.
func WriteErrorFrom(w http.ResponseWriter, r *http.Request, logger *slog.Logger, err error, opts ...ErrorOption) {
	var (
		maxErr *http.MaxBytesError
		ce     *protocol.CodedError
	)
	switch {
	case err == nil:
		logging.FromContext(r.Context(), logger).ErrorContext(r.Context(), "request failed without an error",
			logging.ErrCode(protocol.CodeInternal))
		WriteError(w, r, protocol.CodeInternal, "", nil, opts...)
	case errors.As(err, &maxErr):
		WriteError(w, r, protocol.CodeAPIPayloadTooLarge, "Request body exceeds the maximum size.",
			map[string]any{"maxBytes": maxErr.Limit}, opts...)
	case errors.As(err, &ce) && ce.Code != protocol.CodeInternal && ce.Code.Valid():
		var details map[string]any
		if ce.Field != "" {
			details = map[string]any{"field": ce.Field}
		}
		if ce.RetryAfterMs > 0 {
			if details == nil {
				details = map[string]any{}
			}
			details["retryAfterMs"] = ce.RetryAfterMs
			if w.Header().Get("Retry-After") == "" {
				w.Header().Set("Retry-After", strconv.FormatInt((ce.RetryAfterMs+999)/1000, 10))
			}
		}
		WriteError(w, r, ce.Code, ce.Message, details, opts...)
	default:
		logging.FromContext(r.Context(), logger).ErrorContext(r.Context(), "request failed",
			logging.ErrCode(protocol.CodeOf(err)), slog.Any("error", err))
		WriteError(w, r, protocol.CodeInternal, "", nil, opts...)
	}
}

// requestID returns the id of the request: the one the RequestID middleware put
// in the context, else the X-Request-Id response header, else a fresh random one
// (a request that did not pass through the middleware, in a unit test). The
// body field is required by the schema, so it is never empty.
func requestID(w http.ResponseWriter, r *http.Request) string {
	if id := logging.RequestID(r.Context()); id != "" {
		return id
	}
	if id := w.Header().Get("X-Request-Id"); id != "" {
		return id
	}
	var b [16]byte
	_, _ = rand.Read(b[:]) // never fails on Go 1.24+
	id := hex.EncodeToString(b[:])
	w.Header().Set("X-Request-Id", id)
	return id
}

// clipMessage cuts msg to MaxMessageLen bytes on a rune boundary.
func clipMessage(msg string) string {
	msg = strings.ToValidUTF8(msg, "�")
	if len(msg) <= MaxMessageLen {
		return msg
	}
	n := MaxMessageLen
	for n > 0 && !utf8.RuneStart(msg[n]) {
		n--
	}
	return msg[:n]
}
