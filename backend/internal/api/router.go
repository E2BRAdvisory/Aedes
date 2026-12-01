package api

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Middleware is the shape of every middleware that cmd/server injects (D-09:
// api never imports httpserver). Rate-limit classes, CORS, BYOK and the like
// are built there (httpserver/middleware, ai.BYOK) and handed over per group.
type Middleware = func(http.Handler) http.Handler

// Groups are the middleware chains of each route group, outermost first. All
// fields are optional. The chain of the whole router is NOT here: cmd/server
// wraps Router.Handler() with it (RequestID -> AccessLog -> Recover -> RealIP ->
// IPAllow -> SecurityHeaders/EmbedHeaders -> CORS -> router), because it must
// also cover the web catch-all. CORS in particular belongs to the global chain
// and never to a group: chi runs group middleware only for registered
// endpoints, so a preflight (OPTIONS) would reach MethodNotAllowed without it.
// middleware.CORS filters by itself on /api/v1/ and tells the AI routes apart.
//
// Suggested wiring (P1-T21):
//
//	Public:  (nothing)
//	Legacy:  RateLimiter.Class("api", ..., WithKeyName(api.KeyNameOf)); Guard.Identify runs first
//	         by itself (RequireKey and Endpoint come with Router.Protect)
//	Session: rate class connect_token / turn
//	AI:      BYOK.Middleware, rate class
//	GIF:     rate class gif
//	Pages:   rate classes per route (login, is_room_active, ...)
type Groups struct {
	Public, Legacy, Session, AI, GIF, Pages []Middleware
}

// Options configure NewRouter.
type Options struct {
	// Guard authenticates API keys and holds the disabled list. Required.
	Guard *Guard
	// Groups are the per-group middleware injected by cmd/server.
	Groups Groups
	// Fallback serves every request that matches no route and is not under
	// /api/ (the web.Handler catch-all, mounted by P1-T21). Nil answers a plain 404.
	Fallback http.Handler
	// DisableDocs omits /api/v1/docs and /api/v1/openapi.yaml.
	DisableDocs bool
}

// Router is the REST router. Handlers register themselves on the group they
// belong to, with the full path. Legacy routes are registered with Protect, the
// normal way, which composes RequireKey and Endpoint(name) so that a route
// cannot be left without authentication by oversight:
//
//	rt.Protect("token").Get("/api/v1/token", h)
//
// Registering straight on Legacy is for the deliberately public routes only
// (activeRooms per [04]); apitest.RequireLegacyAuth fails any other.
type Router struct {
	mux *chi.Mux
	// pre wrap the whole mux, outermost first, for rules that must see the
	// request before chi routes it (chi matches RawPath when a client
	// percent-encodes a path, which the web fallback does not). Set only by
	// Register* before serving starts.
	pre   []Middleware
	guard *Guard
	// Public: unauthenticated machine/human documentation and similar.
	Public chi.Router
	// Legacy: /api/v1/{stats,token,meetings,meeting,join,activeRooms}. The
	// group runs Identify and the injected middleware; routes add
	// Guard.RequireKey / Guard.Endpoint themselves (activeRooms may be public).
	Legacy chi.Router
	// Session: /api/v1/session/*, /api/v1/turn/*.
	Session chi.Router
	// AI: /api/v1/ai/* (the BYOK headers are accepted only here).
	AI chi.Router
	// GIF: /api/v1/gif/*.
	GIF chi.Router
	// Pages: root-level helpers of the SPA (/isRoomActive, /login, /brand, ...).
	Pages chi.Router
}

// NewRouter builds the router with the groups, the JSON 404/405 under /api/
// and, for anything else, the Fallback.
func NewRouter(opts Options) *Router {
	if opts.Guard == nil {
		panic("api: NewRouter requires a Guard")
	}
	mux := chi.NewRouter()
	rt := &Router{mux: mux, guard: opts.Guard}
	group := func(mws []Middleware, pre ...Middleware) chi.Router {
		var g chi.Router
		mux.Group(func(r chi.Router) {
			r.Use(pre...)
			r.Use(mws...)
			g = r
		})
		return g
	}
	rt.Public = group(opts.Groups.Public)
	rt.Legacy = group(opts.Groups.Legacy, opts.Guard.Identify)
	rt.Session = group(opts.Groups.Session)
	rt.AI = group(opts.Groups.AI)
	rt.GIF = group(opts.Groups.GIF)
	rt.Pages = group(opts.Groups.Pages)

	if !opts.DisableDocs {
		mountDocs(rt.Public)
	}
	mux.NotFound(func(w http.ResponseWriter, r *http.Request) {
		dropAIBYOKHeaders(r)
		if isAPIPath(r.URL.Path) {
			WriteError(w, r, protocol.CodeAPINotFound, "Not found.", nil)
			return
		}
		fallback(opts.Fallback, w, r)
	})
	mux.MethodNotAllowed(func(w http.ResponseWriter, r *http.Request) {
		dropAIBYOKHeaders(r)
		if isAPIPath(r.URL.Path) {
			if allow := allowedMethods(rt.mux, r.URL.Path); allow != "" {
				w.Header().Set("Allow", allow)
			}
			WriteError(w, r, protocol.CodeAPIBadRequest, "Method not allowed.", nil, WithStatus(http.StatusMethodNotAllowed))
			return
		}
		fallback(opts.Fallback, w, r)
	})
	return rt
}

func fallback(h http.Handler, w http.ResponseWriter, r *http.Request) {
	if h == nil {
		http.NotFound(w, r)
		return
	}
	h.ServeHTTP(w, r)
}

// dropAIBYOKHeaders deletes the BYOK headers of a request for a path of the AI group that no route took (404, 405):
// those never pass the AI middleware (BYOK.Hold), and a key must not outlive any answer ([03] 4.3).
func dropAIBYOKHeaders(r *http.Request) {
	if p := r.URL.Path; p == "/api/v1/ai" || strings.HasPrefix(p, "/api/v1/ai/") {
		r.Header.Del(ai.HeaderBYOKBaseURL)
		r.Header.Del(ai.HeaderBYOKKey)
	}
}

// isAPIPath reports whether path is /api or under /api/.
func isAPIPath(path string) bool { return path == "/api" || strings.HasPrefix(path, "/api/") }

// Handler is the http.Handler to hand to the server (wrapped by cmd/server's
// global chain).
func (rt *Router) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var h http.Handler = rt.mux
		for i := len(rt.pre) - 1; i >= 0; i-- {
			h = rt.pre[i](h)
		}
		h.ServeHTTP(w, r)
	})
}

// allowedMethods lists the methods the router has a handler for at path.
func allowedMethods(mux *chi.Mux, path string) string {
	var ms []string
	for _, m := range []string{http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodOptions} {
		if mux.Match(chi.NewRouteContext(), m, path) {
			ms = append(ms, m)
		}
	}
	return strings.Join(ms, ", ")
}

// Protect returns the Legacy group extended with Guard.RequireKey and
// Guard.Endpoint(name): the way to register /api/v1/{stats,token,meetings,
// meeting,join,activeRooms}. name is the segment after /api/v1/.
func (rt *Router) Protect(name string) chi.Router {
	return rt.Legacy.With(rt.guard.RequireKey, rt.guard.Endpoint(name))
}

// Route is one registered method and pattern.
type Route struct{ Method, Pattern string }

// Routes lists every registered route (chi.Walk), for tests and diagnostics.
func (rt *Router) Routes() []Route {
	var out []Route
	_ = chi.Walk(rt.mux, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		out = append(out, Route{Method: method, Pattern: route})
		return nil
	})
	return out
}

// ---- BEGIN P2-T27: RoomSession (the room-scoped apiToken) -------------------------------------

// APITokenVerifier is what RoomSession needs of *auth.ServiceTokens: signature, expiry and
// claims of an apiToken. It says nothing about membership.
type APITokenVerifier interface {
	VerifyAPIToken(token string) (auth.APIClaims, error)
}

// RoomMembership answers whether a session is a live member of a room. RoomDirectory
// satisfies it (room.RoomManager.IsMember: lock-free, never enters a hub).
type RoomMembership interface {
	IsMember(roomID, sessionID string) bool
}

// RoomSession is the verifier of the `RoomSession` security scheme of [04]: Authorization:
// Bearer <apiToken>, then the scope the endpoint needs, then live membership of the token's
// session in the token's room, checked on EVERY use so that a peer that left or was kicked
// loses REST access at once, before the token expires. The token is a secret: it is never
// logged and never echoed in an answer.
type RoomSession struct {
	tokens  APITokenVerifier
	members RoomMembership
}

// NewRoomSession builds the verifier. A nil argument fails closed: without a token verifier
// every Bearer is refused (401), without a membership source every one is refused (403).
func NewRoomSession(tokens APITokenVerifier, members RoomMembership) *RoomSession {
	return &RoomSession{tokens: tokens, members: members}
}

// Verify authenticates the Bearer credential of r for an endpoint that needs scope (one of
// auth.ScopeAI, auth.ScopeGIF, auth.ScopeTurn). The error is always a *protocol.CodedError
// whose code is one of:
//
//   - auth.unauthorized (401): no Bearer, or a token that does not verify (bad signature,
//     wrong purpose, malformed claims);
//   - auth.token_expired (401): a well-formed token past its expiry (the SPA refreshes it with
//     session.token.refresh; [02] 2.9);
//   - auth.forbidden (403): the token does not grant scope;
//   - room.not_joined (403): the token is valid but its session is no longer a member of
//     its room (left, kicked, banned, room closed).
func (s *RoomSession) Verify(r *http.Request, scope string) (auth.APIClaims, error) {
	tok, ok := bearerToken(r)
	if !ok || s == nil || s.tokens == nil {
		return auth.APIClaims{}, protocol.NewError(protocol.CodeAuthUnauthorized, "", "Authentication required.")
	}
	claims, err := s.tokens.VerifyAPIToken(tok)
	if err != nil {
		code := auth.JWTErrorCode(err)
		msg := "The room session token is invalid."
		if code == protocol.CodeAuthTokenExpired {
			msg = "The room session token has expired."
		}
		return auth.APIClaims{}, protocol.NewError(code, "", msg)
	}
	if !claims.HasScope(scope) {
		return auth.APIClaims{}, protocol.NewError(protocol.CodeAuthForbidden, "", "The room session token does not grant this scope.")
	}
	if s.members == nil || !s.members.IsMember(claims.Room, claims.SessionID) {
		return auth.APIClaims{}, protocol.NewError(protocol.CodeRoomNotJoined, "", "The session is not a member of this room.")
	}
	return claims, nil
}

// PeerFor adapts Verify to TurnEndpoint.RoomSession: the peer id (the `sub` of the token, a
// UUIDv7 and never a session id) for the TURN username. A refusal is the *protocol.CodedError
// of Verify.
func (s *RoomSession) PeerFor(scope string) func(r *http.Request) (peerID string, ok bool, err error) {
	return func(r *http.Request) (string, bool, error) {
		claims, err := s.Verify(r, scope)
		if err != nil {
			return "", false, err
		}
		return claims.PeerID, true, nil
	}
}

type roomSessionKey struct{}

// RoomSessionFrom returns the verified claims that Middleware put in the context.
func RoomSessionFrom(ctx context.Context) (auth.APIClaims, bool) {
	c, ok := ctx.Value(roomSessionKey{}).(auth.APIClaims)
	return c, ok
}

// Middleware requires a verified apiToken with scope for every request of the group it wraps
// (the AI and GIF routes of P3 mount it); the claims are available to the handler through
// RoomSessionFrom. Preflights are answered before the router by the CORS middleware.
func (s *RoomSession) Middleware(scope string) Middleware {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			claims, err := s.Verify(r, scope)
			if err != nil {
				writeRoomSessionError(w, r, err)
				return
			}
			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), roomSessionKey{}, claims)))
		})
	}
}

// writeRoomSessionError answers a refusal of Verify. Only the four codes Verify can produce
// pass: anything else (a hook that returns another error) is a 401, never a 500 or a
// fall-through to a weaker credential.
func writeRoomSessionError(w http.ResponseWriter, r *http.Request, err error) {
	code, msg := protocol.CodeAuthUnauthorized, "Invalid or expired token."
	var ce *protocol.CodedError
	if errors.As(err, &ce) {
		switch ce.Code {
		case protocol.CodeAuthUnauthorized, protocol.CodeAuthTokenExpired, protocol.CodeAuthForbidden, protocol.CodeRoomNotJoined:
			code, msg = ce.Code, ce.Message
		}
	}
	WriteError(w, r, code, msg, nil)
}

// ---- END P2-T27 --------------------------------------------------------------------------------
