package api

// This file is shared between tasks: each task keeps its routes in a delimited block.

// ---- BEGIN P1-T15: GET /api/v1/turn/credentials ----------------------------------------------

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// TurnPath is the route of the ephemeral ICE configuration.
const TurnPath = "/api/v1/turn/credentials"

// IcetestMaxTTL is the credential lifetime cap for the anonymous /icetest path.
const IcetestMaxTTL = 600 * time.Second

// Bounds of the `ttl` query parameter ([04]).
const (
	turnTTLMin = 300
	turnTTLMax = 86400
)

// ICEProvider is what the endpoint needs from internal/turn (implemented by *turn.Issuer).
type ICEProvider interface {
	// Config returns the ICE configuration for id and whether it carries TURN
	// credentials, from a single configuration snapshot; ttl 0 means the configured
	// lifetime, a smaller positive ttl shortens it.
	Config(id string, now time.Time, ttl time.Duration) (protocol.ICEConfig, bool)
}

// TurnEndpoint serves GET /api/v1/turn/credentials. Authentication, in order:
//
//  1. a Bearer credential: only through RoomSession (the room-scoped apiToken with live
//     membership, filled in by P2-T27). With a Bearer header and no hook, or a hook that
//     refuses, the answer is 401: there is never a fallback to the cookie or anonymous;
//  2. the host session cookie, through HostSession (nil disables this path);
//  3. anonymous, only when IcetestPublic() is true AND AnonAllow is set: the per-IP
//     limiter is mandatory, so a nil AnonAllow keeps the path closed (401). The TTL is
//     clamped to IcetestMaxTTL.
//
// For 2 and 3 the identifier in the username is a fresh random UUIDv7, never a user or
// session identifier. Without TURN configured the answer is 503 turn.disabled.
type TurnEndpoint struct {
	ICE ICEProvider
	// RoomSession verifies a Bearer credential and returns the peer id to use in the
	// username. nil = Bearer unsupported. An error or !ok is answered with 401.
	RoomSession func(r *http.Request) (peerID string, ok bool, err error)
	// HostSession reports whether the request carries a valid host session cookie.
	HostSession func(*http.Request) bool
	// IcetestPublic reads turn.icetest_public (live, so hot reload applies).
	IcetestPublic func() bool
	// AnonAllow is the per-IP limiter of the anonymous path. Required for it to open.
	AnonAllow func(*http.Request) bool
	Now       func() time.Time
}

// Register mounts the route on the session group with its full path.
func (e *TurnEndpoint) Register(rt *Router) { rt.Session.Get(TurnPath, e.ServeHTTP) }

func (e *TurnEndpoint) now() time.Time {
	if e.Now != nil {
		return e.Now()
	}
	return time.Now()
}

func bearerToken(r *http.Request) (string, bool) {
	h := r.Header.Get("Authorization")
	if len(h) < 7 || !strings.EqualFold(h[:7], "bearer ") {
		return "", false
	}
	t := strings.TrimSpace(h[7:])
	return t, t != ""
}

// ServeHTTP implements http.Handler.
func (e *TurnEndpoint) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var ttl time.Duration
	if q := r.URL.Query().Get("ttl"); q != "" {
		n, err := strconv.Atoi(q)
		if err != nil || n < turnTTLMin || n > turnTTLMax {
			WriteError(w, r, protocol.CodeAPIBadRequest, "Invalid ttl.", map[string]any{"field": "ttl"})
			return
		}
		ttl = time.Duration(n) * time.Second
	}

	var id string
	_, hasBearer := bearerToken(r)
	switch {
	case hasBearer:
		peer, ok, err := "", false, error(nil)
		if e.RoomSession != nil {
			peer, ok, err = e.RoomSession(r)
		}
		if err != nil || !ok || peer == "" {
			WriteError(w, r, protocol.CodeAuthUnauthorized, "Invalid or expired token.", nil)
			return
		}
		id = peer
	case e.HostSession != nil && e.HostSession(r):
		id = logging.NewID()
	case e.IcetestPublic != nil && e.IcetestPublic() && e.AnonAllow != nil:
		if !e.AnonAllow(r) {
			WriteError(w, r, protocol.CodeRateLimited, "Too many requests.", nil, WithRetryAfter(time.Minute))
			return
		}
		if ttl == 0 || ttl > IcetestMaxTTL {
			ttl = IcetestMaxTTL
		}
		id = logging.NewID()
	default:
		WriteError(w, r, protocol.CodeAuthUnauthorized, "Authentication required.", nil)
		return
	}

	cfg, hasTURN := e.ICE.Config(id, e.now(), ttl)
	if !hasTURN {
		WriteError(w, r, protocol.CodeTurnDisabled, "TURN is not configured.", nil)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	raw, err := json.Marshal(cfg)
	if err != nil {
		WriteError(w, r, protocol.CodeInternal, "", nil)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(append(raw, '\n')) // a failed write means the client is gone
}

// ---- END P1-T15 --------------------------------------------------------------------------------
