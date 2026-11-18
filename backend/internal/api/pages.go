package api

// pages.go holds the root-level handlers of the SPA helpers (Router.Pages).
// Blocks are delimited by the BEGIN/END markers so that P1-T18 can append its own
// helpers without touching them.

import (
	"encoding/json"
	"errors"
	"log/slog"
	"mime"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// --- BEGIN P1-T11: host login, logout, logged, hostIdentity -----------------

const (
	// loginBodyMaxBytes bounds the body of POST /login (two short fields).
	loginBodyMaxBytes  int64 = 16 << 10
	loginUsernameMax         = 254 // [04] LoginRequest
	loginPasswordMax         = 256
	loginFailedMessage       = "Invalid credentials."
)

// HostAuthOptions are the collaborators of the host login endpoints.
type HostAuthOptions struct {
	// Users verifies host accounts (required).
	Users *auth.HostUsers
	// Pool runs the bcrypt comparisons (required; the pool shared with the room
	// password checks, so that bcrypt work stays bounded).
	Pool auth.BcryptPool
	// Limiter is the login limiter, charge-first (required). Its key is ip|user.
	Limiter *auth.AttemptLimiter
	// Sessions seals the session cookie (required).
	Sessions *auth.SessionManager
	// JWT issues the peer token returned by /login and verifies the Bearer of
	// /hostIdentity (required).
	JWT *auth.PeerJWT
	// ClientIP returns the client address, and false when it is missing or
	// degraded (the resolved address is a trusted proxy). cmd/server adapts
	// middleware.ClientIP/ClientIPDegraded. Required: a login with no usable
	// address is refused (403 auth.forbidden) rather than charged to a bucket
	// shared by every such request.
	ClientIP func(*http.Request) (netip.Addr, bool)
	// PublicURL is server.public_url: its origin is a trusted Origin for POST /login
	// besides the request host.
	PublicURL string
	// LoginMiddleware wraps POST /login only (the `login` rate class).
	LoginMiddleware []Middleware
	// IdentityMiddleware wraps GET /hostIdentity only.
	IdentityMiddleware []Middleware
	// Shell is the SPA shell served by GET /logged for an authenticated session;
	// an anonymous request is redirected to /login. Nil leaves /logged to the
	// fallback (the plain shell).
	Shell http.Handler
	// LogoutRedirect lets OIDC (P1-T13) choose where /logout goes: it returns
	// the URL to redirect to (for example the end-session endpoint) and true.
	// It runs with the session that was just revoked. Nil or false: redirect to "/".
	LogoutRedirect func(w http.ResponseWriter, r *http.Request, s auth.Session) (string, bool)
	// Logger is the redacting logger; nil means slog.Default.
	Logger *slog.Logger
}

// HostAuth is the registered set of host login endpoints.
type HostAuth struct {
	o    HostAuthOptions
	xorg *http.CrossOriginProtection
	// publicOrigin is scheme://host of server.public_url, "" when unset.
	publicOrigin string
}

// RegisterHostAuth registers POST /login, GET /logout, GET /hostIdentity and,
// when o.Shell is set, GET /logged on rt.Pages, and returns the handle other
// handlers use to read the session (HostAuth.Session). GET /login stays the SPA
// shell of the fallback.
func RegisterHostAuth(rt *Router, o HostAuthOptions) (*HostAuth, error) {
	if o.Users == nil || o.Pool == nil || o.Limiter == nil || o.Sessions == nil || o.JWT == nil || o.ClientIP == nil {
		return nil, errors.New("api: host auth: Users, Pool, Limiter, Sessions, JWT and ClientIP are required")
	}
	if o.Logger == nil {
		o.Logger = slog.Default()
	}
	h := &HostAuth{o: o, xorg: http.NewCrossOriginProtection()}
	if u, err := url.Parse(o.PublicURL); err == nil && u.Scheme != "" && u.Host != "" {
		h.publicOrigin = u.Scheme + "://" + u.Host
		if err := h.xorg.AddTrustedOrigin(h.publicOrigin); err != nil {
			return nil, errors.New("api: host auth: invalid public URL origin")
		}
	}
	rt.Pages.With(o.LoginMiddleware...).Post("/login", h.login)
	rt.Pages.Get("/logout", h.logout)
	rt.Pages.With(o.IdentityMiddleware...).Get("/hostIdentity", h.hostIdentity)
	if o.Shell != nil {
		rt.Pages.Get("/logged", h.logged)
	}
	return h, nil
}

// Session returns the session of the request's cookie, sliding it: when the
// cookie is due, a fresh Set-Cookie is added to w (w may be nil to only read).
// A tampered, expired, revoked or foreign-key cookie is anonymous.
func (h *HostAuth) Session(w http.ResponseWriter, r *http.Request) (auth.Session, bool) {
	s, ok := h.o.Sessions.FromRequest(r)
	if !ok {
		return auth.Session{}, false
	}
	if w != nil {
		if n, v, renewed := h.o.Sessions.Renew(s); renewed {
			http.SetCookie(w, h.o.Sessions.Cookie(v, n))
			s = n
		}
	}
	return s, true
}

type loginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

type loginResponse struct {
	Message      string   `json:"message"`
	DisplayName  string   `json:"displayname"`
	AllowedRooms []string `json:"allowedRooms"`
}

type verifyResult struct {
	p  auth.Principal
	ok bool
}

func (h *HostAuth) login(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	log := logging.FromContext(r.Context(), h.o.Logger)
	// CSRF (login CSRF): a cross-origin browser request is refused; requests
	// with neither Origin nor Sec-Fetch-Site (non-browser clients) pass.
	if err := h.xorg.Check(r); err != nil {
		WriteError(w, r, protocol.CodeAuthForbidden, "Cross-origin request refused.", nil)
		return
	}
	req, err := decodeLogin(w, r)
	if err != nil {
		WriteErrorFrom(w, r, h.o.Logger, err)
		return
	}
	ip, ok := h.o.ClientIP(r)
	if !ok || !ip.IsValid() {
		log.WarnContext(r.Context(), "login refused: client address unavailable")
		WriteError(w, r, protocol.CodeAuthForbidden, "Client address unavailable.", nil)
		return
	}
	key := auth.UserKey(ip, req.Username)
	if retry, allowed := h.o.Limiter.Attempt(key); !allowed {
		WriteError(w, r, protocol.CodeAuthLoginBlocked, "Too many failed logins. Try again later.", nil, WithRetryAfter(retry))
		return
	}
	res := make(chan verifyResult, 1)
	if !h.o.Users.VerifyAsync(r.Context(), h.o.Pool, req.Username, req.Password, func(p auth.Principal, ok bool) {
		res <- verifyResult{p, ok} // buffered: never blocks the pool worker
	}) {
		h.o.Limiter.Refund(key)
		WriteError(w, r, protocol.CodeServerBusy, "Server busy. Try again shortly.", nil, WithRetryAfter(time.Second))
		return
	}
	var vr verifyResult
	select {
	case vr = <-res:
	case <-r.Context().Done():
		return // client gone; the attempt stays charged
	}
	if !vr.ok {
		log.InfoContext(r.Context(), "login failed", logging.ErrCode(protocol.CodeAuthLoginFailed))
		WriteError(w, r, protocol.CodeAuthLoginFailed, loginFailedMessage, nil)
		return
	}
	h.o.Limiter.Reset(key)
	// Build the session first: a principal that does not fit in a cookie must not
	// get a "successful" login whose cookie the browser would drop.
	sess, val, err := h.o.Sessions.New(vr.p)
	if errors.Is(err, auth.ErrSessionTooLarge) {
		log.WarnContext(r.Context(), "login refused: session cookie too large (too many allowed rooms)")
		WriteError(w, r, protocol.CodeAuthForbidden, "Account has too many allowed rooms for a session.", nil)
		return
	}
	if err != nil {
		WriteErrorFrom(w, r, h.o.Logger, err)
		return
	}
	tok, _, err := h.o.JWT.Issue(auth.PeerTokenSpec{
		Subject: strings.TrimPrefix(vr.p.Subject, "host:"), Name: vr.p.Name, Rooms: vr.p.Rooms, AllowedRooms: vr.p.Rooms,
	})
	if err != nil {
		WriteErrorFrom(w, r, h.o.Logger, err)
		return
	}
	// Rotate: whatever session the browser held is revoked; the id above is new.
	if old, had := h.o.Sessions.FromRequest(r); had {
		h.o.Sessions.Revoke(old)
	}
	http.SetCookie(w, h.o.Sessions.Cookie(val, sess))
	log.InfoContext(r.Context(), "login succeeded")
	writeHostJSON(w, http.StatusOK, loginResponse{Message: tok, DisplayName: vr.p.Name, AllowedRooms: vr.p.Rooms})
}

// decodeLogin reads a JSON or a urlencoded form body, strictly, and validates the
// two fields. Errors are coded and carry no input text.
func decodeLogin(w http.ResponseWriter, r *http.Request) (loginRequest, error) {
	var req loginRequest
	mt, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if mt == "application/x-www-form-urlencoded" {
		if err := LimitBody(w, r, loginBodyMaxBytes); err != nil {
			return req, err
		}
		if err := r.ParseForm(); err != nil {
			var coded error = protocol.NewError(protocol.CodeAPIBadRequest, "", "Request body is not a valid form.")
			if strings.Contains(err.Error(), "too large") {
				coded = tooLarge(loginBodyMaxBytes)
			}
			return req, coded
		}
		for k := range r.PostForm {
			if k != "username" && k != "password" {
				return req, protocol.NewError(protocol.CodeAPIBadRequest, fieldName(k), "Request body has a field that is not accepted.")
			}
		}
		if len(r.PostForm["username"]) > 1 || len(r.PostForm["password"]) > 1 {
			return req, protocol.NewError(protocol.CodeAPIBadRequest, "", "Duplicate field.")
		}
		req.Username, req.Password = r.PostForm.Get("username"), r.PostForm.Get("password")
	} else if err := DecodeJSON(w, r, &req, loginBodyMaxBytes); err != nil {
		return req, err
	}
	switch {
	case !validLoginField(req.Username, loginUsernameMax):
		return req, protocol.NewError(protocol.CodeAPIBadRequest, "username", "username is required (1-254 characters).")
	case !validLoginField(req.Password, loginPasswordMax):
		return req, protocol.NewError(protocol.CodeAPIBadRequest, "password", "password is required (1-256 characters).")
	}
	return req, nil
}

func validLoginField(s string, maxRunes int) bool {
	n := utf8.RuneCountInString(s)
	return n >= 1 && n <= maxRunes && utf8.ValidString(s) && !strings.ContainsRune(s, 0)
}

// logout clears the cookie and revokes the session. It is a GET ([04]), which
// http.CrossOriginProtection lets through, so the check is explicit: no logout
// when Sec-Fetch-Site is cross-site or same-site, or when Origin is present and is
// neither the request's own origin nor server.public_url. Those requests go to "/"
// with the session untouched. No header at all (typed URL, curl) logs out.
func (h *HostAuth) logout(w http.ResponseWriter, r *http.Request) {
	h.noStore(w)
	if !h.logoutAllowed(r) {
		http.Redirect(w, r, "/", http.StatusFound)
		return
	}
	dest := "/"
	s, had := h.o.Sessions.FromRequest(r)
	if had {
		h.o.Sessions.Revoke(s)
		if h.o.LogoutRedirect != nil {
			if u, ok := h.o.LogoutRedirect(w, r, s); ok && u != "" {
				dest = u
			}
		}
	}
	http.SetCookie(w, auth.ClearCookie())
	http.Redirect(w, r, dest, http.StatusFound)
}

func (h *HostAuth) logoutAllowed(r *http.Request) bool {
	switch r.Header.Get("Sec-Fetch-Site") {
	case "cross-site", "same-site":
		return false
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	if origin == h.publicOrigin {
		return true
	}
	u, err := url.Parse(origin)
	return err == nil && u.Host != "" && u.Host == r.Host
}

func (h *HostAuth) logged(w http.ResponseWriter, r *http.Request) {
	h.noStore(w)
	if _, ok := h.Session(w, r); !ok {
		http.Redirect(w, r, "/login", http.StatusFound)
		return
	}
	h.o.Shell.ServeHTTP(w, r)
}

type identityResponse struct {
	Locked bool   `json:"locked"`
	Name   string `json:"name,omitempty"`
}

// hostIdentity answers whether the Bearer peer JWT pins a display name. A
// missing or invalid token is not an error: {locked:false}.
func (h *HostAuth) hostIdentity(w http.ResponseWriter, r *http.Request) {
	h.noStore(w)
	out := identityResponse{}
	if tok, ok := bearerToken(r); ok {
		if _, c, err := h.o.JWT.VerifyContext(r.Context(), tok); err == nil && c.Name != "" {
			out = identityResponse{Locked: true, Name: c.Name}
		}
	}
	writeHostJSON(w, http.StatusOK, out)
}

func writeHostJSON(w http.ResponseWriter, status int, v any) {
	raw, err := json.Marshal(v)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError) // plain structs: not reachable
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_, _ = w.Write(append(raw, '\n')) // a failed write means the client is gone
}

func (h *HostAuth) noStore(w http.ResponseWriter) { w.Header().Set("Cache-Control", "no-store") }

// SafeLocalPath validates a post-login return target: a local absolute path
// ("/x?y#z"), never a scheme-relative ("//host"), backslash, control-character
// or absolute URL (open redirect). It returns the cleaned target and true, or
// "/" and false.
func SafeLocalPath(next string) (string, bool) {
	if next == "" || len(next) > 2048 || next[0] != '/' || strings.HasPrefix(next, "//") || strings.HasPrefix(next, "/\\") {
		return "/", false
	}
	for _, c := range next {
		if c < 0x20 || c == 0x7f || c == '\\' {
			return "/", false
		}
	}
	u, err := url.Parse(next)
	if err != nil || u.Scheme != "" || u.Host != "" || u.User != nil || !strings.HasPrefix(u.Path, "/") || strings.HasPrefix(u.Path, "//") {
		return "/", false
	}
	return next, true
}

// --- END P1-T11 --------------------------------------------------------------
