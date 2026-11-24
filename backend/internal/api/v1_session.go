package api

// This file is shared between tasks: each task keeps its routes in a delimited block.

// ---- BEGIN P1-T15: GET /api/v1/turn/credentials ----------------------------------------------

import (
	"context"
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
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
//     membership: RoomSession.PeerFor(auth.ScopeTurn), P2-T27). With a Bearer header and no
//     hook, or a hook that refuses, the answer is a refusal (401 auth.unauthorized by default,
//     see RoomSession): there is never a fallback to the cookie or anonymous;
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
	// username. nil = Bearer unsupported (401). A refusal is an error or !ok: a
	// *protocol.CodedError carrying auth.token_expired (401), auth.forbidden or
	// room.not_joined (403) is answered with its own code, so that a client can tell an
	// expired token (refresh it) from one whose session left the room; every other refusal
	// (any other error, !ok, an empty peer id) is 401 auth.unauthorized.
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
			if err == nil {
				err = protocol.NewError(protocol.CodeAuthUnauthorized, "", "Invalid or expired token.")
			}
			writeRoomSessionError(w, r, err)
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

// ---- BEGIN P1-T20: POST /api/v1/session/connect-token ----------------------------------------

// ConnectTokenPath is the route of the connect-ticket mint ([04], [02] 1.4).
const ConnectTokenPath = "/api/v1/session/connect-token" // #nosec G101 -- a route path, not a credential

// The Mattermost join grant cookie (JoinGrantCookie, JoinGrantPath) is declared
// with its store in mattermost.go; the mint consumes it through JoinGrantConsumer.
var _ JoinGrantConsumer = (*JoinGrants)(nil)

// Limits of the request ([04] ConnectTokenRequest).
const (
	connectBodyMax       = 16 << 10
	connectPeerTokenMax  = 4096
	connectSvcTokenMax   = 2048
	connectBusyRetry     = time.Second
	connectDrainingRetry = 2 * time.Second
	connectWSPath        = "/ws"
)

// ConnectTokenRequest is the body of the mint. Every field is optional; the
// pointers tell an absent field (null or missing) from an empty string, which is
// refused as a bad request instead of being read as "no credential".
type ConnectTokenRequest struct {
	PeerToken     *string              `json:"peerToken,omitempty"`
	ServiceTokens *ConnectServiceToken `json:"serviceTokens,omitempty"`
}

// ConnectServiceToken carries the service tokens of the mint (R12).
type ConnectServiceToken struct {
	CreateRoom *string `json:"createRoom,omitempty"`
	Identity   *string `json:"identity,omitempty"`
	Presenter  *string `json:"presenter,omitempty"`
}

// ConnectTokenResponse is the 200 body.
type ConnectTokenResponse struct {
	Ticket    string `json:"ticket"`
	ExpiresAt int64  `json:"expiresAt"`
	URL       string `json:"url"`
}

// PeerTokenVerifier verifies a peer JWT (implemented by *auth.PeerJWT).
type PeerTokenVerifier interface {
	VerifyContext(ctx context.Context, token string) (auth.Principal, auth.Claims, error)
}

// ServiceTokenVerifier verifies the service tokens of R12 (implemented by
// *auth.ServiceTokens). The connect-token mint is the ONLY caller of these three
// methods.
type ServiceTokenVerifier interface {
	VerifyCreateRoom(token string) (string, error)
	VerifyIdentity(token string) (auth.Principal, error)
	VerifyPresenter(token string) (string, auth.Principal, error)
}

// ConnectTokenEndpoint serves POST /api/v1/session/connect-token.
//
// The identity is resolved here, once, and captured in the ticket. Precedence:
//
//	| step | credential                         | present and valid        | present and invalid        |
//	|------|------------------------------------|--------------------------|----------------------------|
//	| 1    | host/OIDC session cookie (hook)    | base identity (wins)     | not distinguishable: absent |
//	| 2    | body peerToken (peer JWT)          | base identity if no 1    | 401, never anonymous        |
//	| 3    | none of the above                  | anonymous base           |                             |
//	| 4    | serviceTokens.identity             | merged: same subject as  | 401                         |
//	|      |                                    | the base, or adopted     |                             |
//	|      |                                    | when the base is anonymous|                            |
//	| 5    | serviceTokens.presenter            | PresenterRoom (room-bound)| 401                        |
//	| 6    | serviceTokens.createRoom           | Principal.CreateRooms     | 401                        |
//	| 7    | aedes_join_grant cookie            | JoinGrantRoom, consumed   | 401, cookie cleared        |
//
// A peerToken is verified even when the session cookie wins (a presented credential
// is never ignored unchecked). A service token whose Subject differs from the
// identity already established (session, peer JWT, or another service token) is
// refused with 401. The tokens are room-bound where [04] says so, but the mint has no
// roomId: the binding is carried in the identity (PresenterRoom, CreateRooms) and the
// hub compares it with the room of room.join. No Authorization header is read.
//
// Hooks left nil are fail-closed: a nil PeerJWT or Service refuses the
// corresponding credential with 401, a nil HostSession never finds a session, a nil
// JoinGrants refuses the grant cookie (401, and clears it).
type ConnectTokenEndpoint struct {
	// Tickets mints the ticket. Required.
	Tickets TicketMinter
	// PeerJWT verifies body.peerToken.
	PeerJWT PeerTokenVerifier
	// Service verifies body.serviceTokens.*.
	Service ServiceTokenVerifier
	// HostSession returns the principal of the __Host-aedes_sess cookie
	// ((*api.HostAuth).Session of P1-T11). Only host_user and oidc principals with a
	// Subject are accepted.
	HostSession func(http.ResponseWriter, *http.Request) (auth.Principal, bool)
	// JoinGrants consumes the Mattermost grant (P2-T24).
	JoinGrants JoinGrantConsumer
	// Draining reports the shutdown drain (503 server.shutting_down).
	Draining func() bool
	// ClientIP returns the client address (the RealIP result, injected by cmd/server);
	// nil falls back to the request context and then to RemoteAddr.
	ClientIP func(*http.Request) (netip.Addr, bool)
	// ExtraOrigins returns the origins other than the request's own host that may
	// call this endpoint (public_url and http.embed.origins), like "https://host".
	ExtraOrigins func() []string
	// Logger receives refusals (code and field only, never a credential).
	Logger *slog.Logger
}

// Register mounts the route on the session group behind limit, which is required
// (nil panics: an unthrottled mint is a misconfiguration). The wiring (P1-T21) must
// pass RateLimiter.Class("connect_token", ...) and set ClientIP from the RealIP
// middleware. The registry holds at most 10000 tickets for 60 s, so a flood that gets
// past the per-IP limiter (many addresses) saturates it and every mint answers
// server.busy until tickets expire: the per-IP class is the only defence against
// that, and it must be per client address, never global.
func (e *ConnectTokenEndpoint) Register(rt *Router, limit Middleware) {
	if limit == nil {
		panic("api: ConnectTokenEndpoint.Register requires the connect_token rate-limit middleware")
	}
	rt.Session.With(limit).Post(ConnectTokenPath, e.ServeHTTP)
}

func (e *ConnectTokenEndpoint) logger() *slog.Logger {
	if e.Logger != nil {
		return e.Logger
	}
	return slog.Default()
}

func (e *ConnectTokenEndpoint) clientIP(r *http.Request) netip.Addr {
	if e.ClientIP != nil {
		if ip, ok := e.ClientIP(r); ok {
			return ip
		}
		return netip.Addr{}
	}
	if ip, err := netip.ParseAddr(logging.RemoteIP(r.Context())); err == nil {
		return ip
	}
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		if ip, err := netip.ParseAddr(host); err == nil {
			return ip
		}
	}
	return netip.Addr{}
}

// originAllowed is the CSRF gate: the SPA calls this POST with credentials, so the
// session cookie rides along. A browser always sends Origin on a cross-origin POST;
// a request without Origin passes only when Sec-Fetch-Site does not say it came
// from another site (curl and servers send neither).
func (e *ConnectTokenEndpoint) originAllowed(r *http.Request) bool {
	site := r.Header.Get("Sec-Fetch-Site")
	origin := r.Header.Get("Origin")
	if origin == "" {
		return site == "" || site == "same-origin" || site == "none"
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return false // includes "null"
	}
	listed := false
	if e.ExtraOrigins != nil {
		for _, o := range e.ExtraOrigins() {
			if strings.EqualFold(strings.TrimRight(o, "/"), u.Scheme+"://"+u.Host) {
				listed = true
				break
			}
		}
	}
	switch site {
	case "same-site", "cross-site":
		// Browsers never send a same-host Origin with these; a request that claims it
		// is forged, so only an explicitly listed origin passes.
		return listed
	}
	return listed || strings.EqualFold(u.Host, r.Host)
}

// credFailure is a refused credential.
type credFailure struct {
	code  protocol.ErrorCode
	field string
	msg   string
}

func unauthorized(field, msg string) *credFailure {
	return &credFailure{code: protocol.CodeAuthUnauthorized, field: field, msg: msg}
}

func tokenFailure(field string, err error) *credFailure {
	f := &credFailure{code: auth.JWTErrorCode(err), field: field, msg: "The token is invalid."}
	if f.code == protocol.CodeAuthTokenExpired {
		f.msg = "The token has expired."
	}
	return f
}

func clearJoinGrant(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name: JoinGrantCookie, Value: "", Path: JoinGrantPath,
		MaxAge: -1, HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode,
	})
}

func tokenField(p *string, field string, limit int) (string, *credFailure, bool) {
	if p == nil {
		return "", nil, false
	}
	if *p == "" || len(*p) > limit {
		return "", &credFailure{code: protocol.CodeAPIBadRequest, field: field, msg: "Invalid token field."}, true
	}
	return *p, nil, true
}

// resolve implements the precedence table. It does not consume the join grant.
func (e *ConnectTokenEndpoint) resolve(w http.ResponseWriter, r *http.Request, req *ConnectTokenRequest) (auth.ConnectIdentity, *credFailure) {
	var id auth.ConnectIdentity
	base := auth.Principal{Source: auth.SourceAnonymous}

	// 1. session cookie.
	sessioned := false
	if e.HostSession != nil {
		if p, ok := e.HostSession(w, r); ok {
			if p.Subject == "" || (p.Source != auth.SourceHostUser && p.Source != auth.SourceOIDC) {
				return id, unauthorized("session", "The session is not valid.")
			}
			base, sessioned = p.Clone(), true
			base.CreateRooms = nil // only a verified createRoom token may fill it
		}
	}

	// 2. peer JWT (always verified when presented, even if the session wins).
	if tok, bad, present := tokenField(req.PeerToken, "peerToken", connectPeerTokenMax); bad != nil {
		return id, bad
	} else if present {
		if e.PeerJWT == nil {
			return id, unauthorized("peerToken", "Peer tokens are not accepted.")
		}
		p, _, err := e.PeerJWT.VerifyContext(r.Context(), tok)
		if err != nil {
			return id, tokenFailure("peerToken", err)
		}
		if !sessioned {
			base = p.Clone()
			base.Source = auth.SourcePeerJWT
			base.CreateRooms = nil // only a verified createRoom token may fill it
		}
	}

	// 4-6. service tokens.
	if st := req.ServiceTokens; st != nil {
		anon := base.Subject == ""
		subject := base.Subject // identity established so far ("" = none)
		agree := func(field, s string) *credFailure {
			if s != "" && subject != "" && s != subject {
				return unauthorized(field, "The token belongs to another identity.")
			}
			return nil
		}
		if tok, bad, present := tokenField(st.Identity, "serviceTokens.identity", connectSvcTokenMax); bad != nil {
			return id, bad
		} else if present {
			if e.Service == nil {
				return id, unauthorized("serviceTokens.identity", "Service tokens are not accepted.")
			}
			ip, err := e.Service.VerifyIdentity(tok)
			if err != nil {
				return id, tokenFailure("serviceTokens.identity", err)
			}
			if f := agree("serviceTokens.identity", ip.Subject); f != nil {
				return id, f
			}
			if anon {
				src := ip.Source
				if src == "" {
					src = auth.SourceServiceToken
				}
				if src != auth.SourceOIDC && src != auth.SourceServiceToken {
					return id, unauthorized("serviceTokens.identity", "The token is not valid.")
				}
				base = auth.Principal{Subject: ip.Subject, Name: ip.Name, Email: ip.Email, LockName: ip.LockName, Source: src}
			} else {
				if ip.Name != "" {
					base.Name = ip.Name
				}
				base.LockName = base.LockName || ip.LockName
			}
			subject = base.Subject
		}
		if tok, bad, present := tokenField(st.Presenter, "serviceTokens.presenter", connectSvcTokenMax); bad != nil {
			return id, bad
		} else if present {
			if e.Service == nil {
				return id, unauthorized("serviceTokens.presenter", "Service tokens are not accepted.")
			}
			room, pp, err := e.Service.VerifyPresenter(tok)
			if err != nil {
				return id, tokenFailure("serviceTokens.presenter", err)
			}
			if f := agree("serviceTokens.presenter", pp.Subject); f != nil {
				return id, f
			}
			if !protocol.IsRoomID(room) {
				return id, unauthorized("serviceTokens.presenter", "The token is not valid.")
			}
			id.PresenterRoom = room
		}
		if tok, bad, present := tokenField(st.CreateRoom, "serviceTokens.createRoom", connectSvcTokenMax); bad != nil {
			return id, bad
		} else if present {
			if e.Service == nil {
				return id, unauthorized("serviceTokens.createRoom", "Service tokens are not accepted.")
			}
			room, err := e.Service.VerifyCreateRoom(tok)
			if err != nil {
				return id, tokenFailure("serviceTokens.createRoom", err)
			}
			main, ok := protocol.MainRoomOf(room)
			if !ok {
				return id, unauthorized("serviceTokens.createRoom", "The token is not valid.")
			}
			base.CreateRooms = []string{main}
		}
	}
	id.Principal = base
	return id, nil
}

// ServeHTTP implements http.Handler.
func (e *ConnectTokenEndpoint) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if e.Draining != nil && e.Draining() {
		WriteError(w, r, protocol.CodeServerShuttingDown, "The server is shutting down.", nil, WithRetryAfter(connectDrainingRetry))
		return
	}
	if !e.originAllowed(r) {
		WriteError(w, r, protocol.CodeAuthForbidden, "Cross-origin request refused.", nil)
		return
	}

	var req ConnectTokenRequest
	if r.ContentLength != 0 && r.Body != nil && r.Body != http.NoBody {
		if err := DecodeJSON(w, r, &req, connectBodyMax); err != nil {
			WriteErrorFrom(w, r, e.Logger, err)
			return
		}
	}

	id, fail := e.resolve(w, r, &req)
	if fail != nil {
		e.refuse(w, r, fail, false)
		return
	}

	// Two-phase mint: everything that can fail without side effects on the grant
	// (Reserve: registry full, entropy, unusable client address) happens first, so a
	// 503/500 leaves the join grant and its cookie intact for the retry. The grant is
	// burned only after that, and a refused grant releases the reservation.
	hold, err := e.Tickets.Reserve(e.clientIP(r))
	if err != nil {
		WriteErrorFrom(w, r, e.Logger, err, WithRetryAfter(connectBusyRetryFor(err)))
		return
	}
	defer hold.Release() // no-op once committed

	if c, err := r.Cookie(JoinGrantCookie); err == nil {
		var room string
		ok := false
		if e.JoinGrants != nil && c.Value != "" {
			room, ok = e.JoinGrants.Consume(c.Value)
		}
		if !ok || !protocol.IsRoomID(room) {
			e.refuse(w, r, unauthorized("aedes_join_grant", "The join grant is invalid or expired."), true)
			return
		}
		id.JoinGrantRoom = room
		clearJoinGrant(w)
	}
	ticket, exp := hold.Commit(id)
	raw, err := json.Marshal(ConnectTokenResponse{Ticket: ticket, ExpiresAt: exp.UnixMilli(), URL: connectWSPath})
	if err != nil {
		WriteError(w, r, protocol.CodeInternal, "", nil)
		return
	}
	logging.FromContext(r.Context(), e.logger()).DebugContext(r.Context(), "connect ticket minted", slog.Any("identity", id))
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(append(raw, '\n')) // a failed write means the client is gone
}

// connectBusyRetryFor returns the Retry-After of a mint failure: the minter's own for a
// CodedError that carries one, none otherwise (WriteErrorFrom adds it itself).
func connectBusyRetryFor(err error) time.Duration {
	if protocol.CodeOf(err) == protocol.CodeServerBusy {
		return connectBusyRetry
	}
	return 0
}

func (e *ConnectTokenEndpoint) refuse(w http.ResponseWriter, r *http.Request, f *credFailure, clearGrant bool) {
	if clearGrant {
		clearJoinGrant(w)
	}
	logging.FromContext(r.Context(), e.logger()).InfoContext(r.Context(), "connect token refused",
		logging.ErrCode(f.code), slog.String("field", f.field))
	WriteError(w, r, f.code, f.msg, map[string]any{"field": f.field})
}

// ---- END P1-T20 --------------------------------------------------------------------------------
