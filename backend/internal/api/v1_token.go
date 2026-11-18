package api

import (
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

const (
	tokenUsernameMax = 254
	tokenPasswordMax = 256
	tokenRoomsMax    = 100
)

var expirePattern = regexp.MustCompile(`^([0-9]{1,4})([smhd])$`)

// TokenRequest is schema TokenRequest of [04]; PeerTokenSpec is the same
// without `rooms`.
type TokenRequest struct {
	Username  string   `json:"username"`
	Password  string   `json:"password,omitempty"`
	Presenter bool     `json:"presenter,omitempty"`
	Expire    string   `json:"expire,omitempty"`
	Rooms     []string `json:"rooms,omitempty"`
}

// PeerTokenSpec is schema PeerTokenSpec of [04].
type PeerTokenSpec struct {
	Username  string `json:"username"`
	Password  string `json:"password,omitempty"`
	Presenter bool   `json:"presenter,omitempty"`
	Expire    string `json:"expire,omitempty"`
}

// TokenResponse is schema TokenResponse of [04].
type TokenResponse struct {
	Token string `json:"token"`
}

func invalidField(w http.ResponseWriter, r *http.Request, field, msg string) {
	WriteError(w, r, protocol.CodeAPIValidationFailed, msg, map[string]any{"field": field})
}

// validUsername applies the subject rules of auth (valid UTF-8, no control
// characters, at most 256 bytes) and the 254 characters of [04].
func validUsername(s string) bool {
	n := utf8.RuneCountInString(s)
	return n >= 1 && n <= tokenUsernameMax && len(s) <= 256 && utf8.ValidString(s) &&
		!strings.ContainsFunc(s, unicode.IsControl)
}

// parseExpire turns `30m`, `1h`, `7d` into a duration; a zero value such as `0h` is allowed by the
// pattern of [04] and means the shortest lifetime Issue produces, one second; the empty string is the
// default (zero: auth.jwt.ttl). Clamping to auth.token.max_ttl is done by Issue.
func parseExpire(s string) (time.Duration, bool) {
	if s == "" {
		return 0, true
	}
	m := expirePattern.FindStringSubmatch(s)
	if m == nil {
		return 0, false
	}
	n, _ := strconv.Atoi(m[1])
	if n == 0 {
		return time.Second, true
	}
	unit := map[string]time.Duration{"s": time.Second, "m": time.Minute, "h": time.Hour, "d": 24 * time.Hour}[m[2]]
	return time.Duration(n) * unit, true
}

// issueToken verifies the credentials (when host users exist) and mints the
// peer JWT. rooms narrows the allow-list; it can never widen it. It writes the
// error response itself and returns ok=false in that case.
func (l *legacyAPI) issueToken(w http.ResponseWriter, r *http.Request, spec PeerTokenSpec, rooms []string) (string, bool) {
	if l.JWT == nil {
		WriteError(w, r, protocol.CodeAPIEndpointDisabled, endpointDisabledMessage, nil)
		return "", false
	}
	if !validUsername(spec.Username) {
		invalidField(w, r, "username", "username must be 1 to 254 characters of text without control characters.")
		return "", false
	}
	if len(spec.Password) > tokenPasswordMax {
		invalidField(w, r, "password", "password is too long.")
		return "", false
	}
	if len(rooms) > tokenRoomsMax {
		invalidField(w, r, "rooms", "too many rooms.")
		return "", false
	}
	ttl, ok := parseExpire(spec.Expire)
	if !ok {
		invalidField(w, r, "expire", "expire must look like 30m, 1h or 7d.")
		return "", false
	}
	is := auth.PeerTokenSpec{
		Subject: spec.Username, Presenter: spec.Presenter, Rooms: rooms,
		AllowedRooms: []string{"*"}, TTL: ttl,
	}
	if l.Hosts != nil && l.Hosts.Len() > 0 {
		p, ok := l.verifyHost(w, r, spec.Username, spec.Password)
		if !ok {
			return "", false
		}
		is.Subject = strings.TrimPrefix(p.Subject, "host:")
		is.Name = p.Name
		is.AllowedRooms = p.Rooms
	}
	tok, _, err := l.JWT.Issue(is)
	switch {
	case err == nil:
		return tok, true
	case errors.Is(err, auth.ErrJWTSpec):
		// The text names a field of the request, never a secret; the client gets a fixed message.
		WriteError(w, r, protocol.CodeAPIValidationFailed, "The token request is outside what this user may obtain.", nil)
	default:
		logging.FromContext(r.Context(), l.log).ErrorContext(r.Context(), "issue peer token failed", slog.String("err", err.Error()))
		WriteError(w, r, protocol.CodeInternal, "", nil)
	}
	return "", false
}

// verifyHost checks username and password against the host users, in constant
// time and (with a pool) off this goroutine.
func (l *legacyAPI) verifyHost(w http.ResponseWriter, r *http.Request, username, password string) (auth.Principal, bool) {
	type result struct {
		p  auth.Principal
		ok bool
	}
	var res result
	if l.Limiter == nil || l.ClientIP == nil {
		logging.FromContext(r.Context(), l.log).ErrorContext(r.Context(), "host credentials refused: no attempt limiter wired")
		WriteError(w, r, protocol.CodeAuthForbidden, "Credentials cannot be checked right now.", nil)
		return auth.Principal{}, false
	}
	addr, ok := l.ClientIP(r)
	if !ok || !addr.IsValid() {
		logging.FromContext(r.Context(), l.log).ErrorContext(r.Context(), "host credentials refused: client address unknown")
		WriteError(w, r, protocol.CodeAuthForbidden, "Credentials cannot be checked right now.", nil)
		return auth.Principal{}, false
	}
	key := auth.UserKey(addr, username)
	if retry, allowed := l.Limiter.Attempt(key); !allowed {
		WriteError(w, r, protocol.CodeRateLimited, "Too many attempts, retry later.", nil, WithRetryAfter(max(retry, time.Second)))
		return auth.Principal{}, false
	}
	if l.Pool == nil {
		res.p, res.ok = l.Hosts.Verify(username, password)
	} else {
		ch := make(chan result, 1) // done must not block
		if !l.Hosts.VerifyAsync(r.Context(), l.Pool, username, password, func(p auth.Principal, ok bool) { ch <- result{p, ok} }) {
			l.Limiter.Refund(key)
			WriteError(w, r, protocol.CodeServerBusy, "The server is busy, retry shortly.", nil, WithRetryAfter(time.Second))
			return auth.Principal{}, false
		}
		select {
		case res = <-ch:
		case <-r.Context().Done():
			l.Limiter.Refund(key)
			return auth.Principal{}, false
		}
	}
	if res.ok {
		l.Limiter.Reset(key)
	}
	if !res.ok {
		logging.FromContext(r.Context(), l.log).InfoContext(r.Context(), "token request: credentials rejected")
		WriteError(w, r, protocol.CodeAuthLoginFailed, "Invalid credentials.", nil)
		return auth.Principal{}, false
	}
	return res.p, true
}

// token serves createToken.
func (l *legacyAPI) token(w http.ResponseWriter, r *http.Request) {
	var req TokenRequest
	if err := DecodeJSON(w, r, &req, 0); err != nil {
		WriteErrorFrom(w, r, l.log, err)
		return
	}
	tok, ok := l.issueToken(w, r, PeerTokenSpec{Username: req.Username, Password: req.Password, Presenter: req.Presenter, Expire: req.Expire}, req.Rooms)
	if !ok {
		return
	}
	writeJSON(w, r, TokenResponse{Token: tok})
}
