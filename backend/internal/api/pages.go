package api

// pages.go holds the root-level handlers of the SPA helpers (Router.Pages).
// Blocks are delimited by the BEGIN/END markers so that P1-T18 can append its own
// helpers without touching them.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"mime"
	"net/http"
	"net/netip"
	"net/url"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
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

// --- BEGIN P1-T18: page helpers (room activity, brand, buttons, themes, analytics, join routing) ---

const (
	// pageBodyMaxBytes bounds the body of POST /isRoomActive and /isWidgetRoomActive.
	pageBodyMaxBytes int64 = 4 << 10
	// widgetRoomKey is the key of brand.widget that names the support-widget room.
	widgetRoomKey = "room_id"
	// notFoundProbePath is a path web.Handler answers with its real 404 page (it is not a valid room id).
	notFoundProbePath = "/join/."
)

// PageHelpersOptions are the collaborators of RegisterPageHelpers.
type PageHelpersOptions struct {
	// Config returns the live configuration (read on every request, so a reload
	// takes effect at once). Required.
	Config func() *config.Config
	// Directory answers "does the room have peers". Nil behaves as an empty directory.
	Directory RoomDirectory
	// Shell is the web handler (SPA shell and real 404 pages). Required: valid
	// /join?room=... requests, reserved single-segment paths and the 404 pages
	// are handed to it.
	Shell http.Handler
	// HasAsset reports whether a root-relative name ("tokens.css") is a file the
	// bundle serves (web.Handler.HasAsset). The room shortcut never redirects such a
	// path: it goes to Shell. Nil is fail-closed for the app: every segment that
	// contains a "." is handed to Shell, so a room with a "." in its name stays
	// reachable only through /join/{roomId} and /join?room=.
	HasAsset func(name string) bool
	// ActiveMiddleware wraps POST /isRoomActive and /isWidgetRoomActive. Required and
	// non-empty: the wiring passes the `is_room_active` rate class (the endpoint is a
	// room-name oracle without it); RegisterPageHelpers refuses an empty list.
	ActiveMiddleware []Middleware
	// ConfigMiddleware wraps GET /brand, /buttons, /themes and /stats.
	ConfigMiddleware []Middleware
	// Logger is the redacting logger; nil means slog.Default.
	Logger *slog.Logger
	// NormalizeOrigins canonicalises web origins (scheme://host[:port]) for the embedOrigins of GET /brand;
	// the wiring passes middleware.NormalizeOrigins. Nil: embedOrigins is empty.
	NormalizeOrigins func([]string) ([]string, error)
}

type pageHelpers struct {
	PageHelpersOptions
}

// RegisterPageHelpers registers on rt.Pages: POST /isRoomActive, POST /isWidgetRoomActive,
// GET /brand, /buttons, /themes, /stats, GET /join (no query -> 302 /, a legacy room name
// is normalised by a redirect, an invalid or reserved one is a 404 page) and the room
// shortcut GET /{roomId} -> 302 /join/{roomId}. About content is part of /brand
// (brand.about); /about itself is an SPA route of web.Handler.
func RegisterPageHelpers(rt *Router, o PageHelpersOptions) error {
	if o.Config == nil || o.Shell == nil {
		return errors.New("api: page helpers: Config and Shell are required")
	}
	if len(o.ActiveMiddleware) == 0 {
		return errors.New("api: page helpers: ActiveMiddleware (is_room_active rate limit) is required")
	}
	if o.Logger == nil {
		o.Logger = slog.Default()
	}
	p := &pageHelpers{o}
	act := rt.Pages.With(o.ActiveMiddleware...)
	act.Post("/isRoomActive", p.isRoomActive)
	act.Post("/isWidgetRoomActive", p.isWidgetRoomActive)
	cfg := rt.Pages.With(o.ConfigMiddleware...)
	cfg.Get("/brand", p.brand)
	cfg.Get("/buttons", p.buttons)
	cfg.Get("/themes", p.themes)
	cfg.Get("/stats", p.stats)
	rt.Pages.Get("/join", p.join)
	rt.Pages.Head("/join", p.join)
	rt.Pages.Get("/{roomId}", p.roomShortcut)
	rt.Pages.Head("/{roomId}", p.roomShortcut)
	return nil
}

type roomIDBody struct {
	RoomID string `json:"roomId"`
}

type boolMessage struct {
	Message bool `json:"message"`
}

// readRoomID decodes the body and validates the grammar. The 400 depends only on
// the grammar, never on whether the room exists.
func (p *pageHelpers) readRoomID(w http.ResponseWriter, r *http.Request) (string, bool) {
	var b roomIDBody
	if err := DecodeJSON(w, r, &b, pageBodyMaxBytes); err != nil {
		WriteErrorFrom(w, r, p.Logger, err)
		return "", false
	}
	if !protocol.IsMainRoomID(b.RoomID) {
		WriteError(w, r, protocol.CodeRoomInvalidID, "Invalid room id.", nil)
		return "", false
	}
	return b.RoomID, true
}

func (p *pageHelpers) active(r *http.Request, id string) bool {
	return p.Directory != nil && p.Directory.IsActive(r.Context(), id)
}

// isRoomActive answers only when creating a room needs authentication (host
// protection, user auth or OIDC): otherwise the waiting room does not exist and a
// public endpoint would only be a room-name oracle.
func (p *pageHelpers) isRoomActive(w http.ResponseWriter, r *http.Request) {
	c := p.Config()
	if c == nil || (!c.Access.HostProtected && !c.Access.UserAuth && !c.Auth.OIDC.Enabled) {
		WriteError(w, r, protocol.CodeAPIEndpointDisabled, endpointDisabledMessage, nil)
		return
	}
	id, ok := p.readRoomID(w, r)
	if !ok {
		return
	}
	writePageJSON(w, boolMessage{Message: p.active(r, id)})
}

// isWidgetRoomActive is true only for the room named by brand.widget.room_id.
func (p *pageHelpers) isWidgetRoomActive(w http.ResponseWriter, r *http.Request) {
	id, ok := p.readRoomID(w, r)
	if !ok {
		return
	}
	c := p.Config()
	want := ""
	if c != nil {
		want = c.Brand.Widget[widgetRoomKey]
	}
	writePageJSON(w, boolMessage{Message: want != "" && id == want && p.active(r, id)})
}

// brandView is the public projection of brand.* ([04] BrandResponse).
type brandView struct {
	DefaultLanguage     string            `json:"defaultLanguage"`
	TranslationFallback string            `json:"translationFallback"`
	App                 brandAppView      `json:"app"`
	OG                  map[string]string `json:"og"`
	Site                map[string]string `json:"site"`
	HTML                brandHTMLView     `json:"html"`
	About               map[string]string `json:"about"`
	AppSwitcher         map[string]string `json:"appSwitcher"`
	Widget              map[string]string `json:"widget"`
	Pages               brandPagesView    `json:"pages"`
	// EmbedOrigins is http.embed.origins in canonical form (scheme://host[:port]): the redirect bridge
	// of the embedded app posts only to these targetOrigins ([01] 5.11). Public by nature (they are in
	// the CSP frame-ancestors of every page); always an array.
	EmbedOrigins []string `json:"embedOrigins"`
}

type brandAppView struct {
	Name            string `json:"name"`
	Title           string `json:"title"`
	Description     string `json:"description"`
	JoinDescription string `json:"joinDescription"`
}

type brandHTMLView struct {
	Injection bool `json:"injection"`
}

type brandPagesView struct {
	WaitingRoom struct {
		MusicURL string `json:"musicUrl"`
	} `json:"waitingRoom"`
	WhoAreYou map[string]string `json:"whoAreYou"`
}

// isZeroBrand is structural, so a field added to BrandConfig cannot be forgotten.
func isZeroBrand(b config.BrandConfig) bool { return reflect.ValueOf(b).IsZero() }

func copyStrings(m config.StringMap) map[string]string {
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

// canonicalOrigins runs every entry through the injected normaliser (cmd/server passes
// middleware.NormalizeOrigins: api does not import httpserver, D-09) and keeps the ones it accepts, without
// duplicates; an entry in error is left out. Never nil; without a normaliser it is empty (fail-closed).
func canonicalOrigins(norm func([]string) ([]string, error), in []string) []string {
	out := make([]string, 0, len(in))
	if norm == nil {
		return out
	}
	for _, raw := range in {
		got, err := norm([]string{raw})
		if err != nil || len(got) != 1 || slices.Contains(out, got[0]) {
			continue
		}
		out = append(out, got[0])
	}
	return out
}

func (p *pageHelpers) brand(w http.ResponseWriter, r *http.Request) {
	c := p.Config()
	if c == nil || isZeroBrand(c.Brand) {
		writeETagJSON(w, r, map[string]any{"message": false})
		return
	}
	b := c.Brand
	v := brandView{
		DefaultLanguage: b.DefaultLanguage, TranslationFallback: b.TranslationFallback,
		App: brandAppView{Name: b.App.Name, Title: b.App.Title, Description: b.App.Description, JoinDescription: b.App.JoinDescription},
		OG:  copyStrings(b.OG), Site: copyStrings(b.Site), HTML: brandHTMLView{Injection: b.HTML.Injection},
		About: copyStrings(b.About), AppSwitcher: copyStrings(b.AppSwitcher), Widget: copyStrings(b.Widget),
		Pages:        brandPagesView{WhoAreYou: copyStrings(b.Pages.WhoAreYou)},
		EmbedOrigins: canonicalOrigins(p.NormalizeOrigins, c.HTTP.Embed.Origins),
	}
	v.Pages.WaitingRoom.MusicURL = b.Pages.WaitingRoom.MusicURL
	writeETagJSON(w, r, map[string]any{"message": v})
}

// ButtonFlags returns a copy of the UI feature flags by group, or nil when no
// flag is configured. GET /buttons and session.welcome.features take the same values.
func ButtonFlags(b config.ButtonsConfig) map[string]map[string]bool {
	groups := map[string]map[string]bool{
		"main": b.Main, "chat": b.Chat, "caption": b.Caption, "settings": b.Settings,
		"remote": b.Remote, "local": b.Local, "whiteboard": b.Whiteboard, "ai": b.AI,
	}
	out := make(map[string]map[string]bool, len(groups))
	n := 0
	for name, flags := range groups {
		cp := make(map[string]bool, len(flags))
		for k, v := range flags {
			cp[k] = v
		}
		n += len(cp)
		out[name] = cp
	}
	if n == 0 {
		return nil
	}
	return out
}

func (p *pageHelpers) buttons(w http.ResponseWriter, r *http.Request) {
	var msg any = false
	if c := p.Config(); c != nil {
		if f := ButtonFlags(c.Buttons); f != nil {
			msg = f
		}
	}
	writeETagJSON(w, r, map[string]any{"message": msg})
}

var (
	themeTokenRe   = regexp.MustCompile(`^--[A-Za-z0-9_-]{1,64}$`)
	themeNameRe    = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
	themeValueRe   = regexp.MustCompile(`^[A-Za-z0-9#%.,()/_+ -]{1,128}$`)
	themeForbidden = []string{"url(", "expression(", "image-set(", "src("}
)

// cleanTokens keeps only well-formed design-token overrides: a theme can change
// custom properties and nothing else (no url(), no CSS syntax that could break out).
func cleanTokens(m config.StringMap) map[string]string {
	out := make(map[string]string, len(m))
	for k, v := range m {
		lv := strings.ToLower(v)
		bad := !themeTokenRe.MatchString(k) || !themeValueRe.MatchString(v)
		for _, f := range themeForbidden {
			bad = bad || strings.Contains(lv, f)
		}
		if !bad {
			out[k] = v
		}
	}
	return out
}

type themesView struct {
	Default string                       `json:"default"`
	Presets map[string]map[string]string `json:"presets"`
	Custom  map[string]string            `json:"custom"`
}

func (p *pageHelpers) themes(w http.ResponseWriter, r *http.Request) {
	var msg any = false
	if c := p.Config(); c != nil {
		def := c.Themes.Default
		if !themeNameRe.MatchString(def) { // "dark", "light" or the name of a preset; anything else is not offered
			def = ""
		}
		// A bare themes.default (no presets, no custom tokens) is still a document: the default must
		// reach the browser. "false" only when nothing usable is configured.
		if len(c.Themes.Presets) > 0 || len(c.Themes.Custom) > 0 || def != "" {
			v := themesView{Default: def, Presets: map[string]map[string]string{}, Custom: cleanTokens(c.Themes.Custom)}
			for name, tokens := range c.Themes.Presets {
				if themeNameRe.MatchString(name) {
					v.Presets[name] = cleanTokens(tokens)
				}
			}
			msg = v
		}
	}
	writeETagJSON(w, r, map[string]any{"message": msg})
}

type analyticsView struct {
	Enabled bool   `json:"enabled"`
	Src     string `json:"src,omitempty"`
	ID      string `json:"id,omitempty"`
	// Sentry is the browser error reporter (P6-T12), absent while observability.sentry.browser_dsn is
	// unset. It is independent of Enabled (Umami). Additive: [04] AnalyticsConfig lists only enabled/src/id.
	Sentry *sentryView `json:"sentry,omitempty"`
}

// sentryView is the public DSN of the web app's reporter and the environment tag. Never the server DSN.
type sentryView struct {
	DSN         string `json:"dsn"`
	Environment string `json:"environment,omitempty"`
}

// stats serves the client-side telemetry configuration: the Umami snippet and, in sentry, the browser
// error reporter. Disabled (or incomplete) configuration reveals neither the script URL, the website id
// nor the DSN.
func (p *pageHelpers) stats(w http.ResponseWriter, r *http.Request) {
	out := analyticsView{}
	if c := p.Config(); c != nil { // P6-T11: the same validation as the CSP origin (config.StatsConfig)
		if src, id, ok := c.Stats.Analytics(); ok {
			out = analyticsView{Enabled: true, Src: src, ID: id}
		}
		// P6-T12: BrowserReport reads observability.sentry.browser_dsn only; observability.sentry.dsn stays on the server.
		if dsn, env, ok := c.Observability.Sentry.BrowserReport(); ok {
			out.Sentry = &sentryView{DSN: dsn, Environment: env}
		}
	}
	writeETagJSON(w, r, out)
}

// writePageJSON answers 200 with v, never cached (activity flags).
func writePageJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Cache-Control", "no-store")
	writeHostJSON(w, http.StatusOK, v)
}

// writeETagJSON answers a public configuration document: revalidated on every
// use (Cache-Control: no-cache) with a strong ETag of the body, 304 on a match.
func writeETagJSON(w http.ResponseWriter, r *http.Request, v any) {
	raw, err := json.Marshal(v)
	if err != nil {
		WriteError(w, r, protocol.CodeInternal, "", nil)
		return
	}
	sum := sha256.Sum256(raw)
	etag := `"` + hex.EncodeToString(sum[:16]) + `"`
	h := w.Header()
	h.Set("Cache-Control", "no-cache")
	h.Set("ETag", etag)
	if inm := r.Header.Get("If-None-Match"); inm != "" && etagMatches(inm, etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(append(raw, '\n')) // a failed write means the client is gone
	}
}

func etagMatches(header, etag string) bool {
	for _, t := range strings.Split(header, ",") {
		t = strings.TrimPrefix(strings.TrimSpace(t), "W/")
		if t == "*" || t == etag {
			return true
		}
	}
	return false
}

func redirectLocal(w http.ResponseWriter, r *http.Request, location string) {
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, location, http.StatusFound)
}

// notFoundPage answers the real 404 page of the web handler.
func (p *pageHelpers) notFoundPage(w http.ResponseWriter, r *http.Request) {
	r2 := r.Clone(r.Context())
	u := *r.URL
	u.Path, u.RawPath, u.RawQuery = notFoundProbePath, "", ""
	r2.URL = &u
	p.Shell.ServeHTTP(w, r2)
}

// roomShortcut is GET /{roomId}: a valid, non-reserved id redirects to
// /join/{roomId}; reserved segments belong to their own page (the shell decides,
// real 404 included); anything else is a 404. A valid id the bundle does not serve as
// an asset is redirected, so /index.html (not served as a file) goes to /join/index.html.
func (p *pageHelpers) roomShortcut(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "roomId")
	if !protocol.IsMainRoomID(id) ||
		(p.HasAsset == nil && strings.Contains(id, ".")) || (p.HasAsset != nil && p.HasAsset(id)) {
		p.Shell.ServeHTTP(w, r)
		return
	}
	redirectLocal(w, r, "/join/"+id)
}

// join is GET /join. Without a query: 302 /. With a room: a legacy name (spaces,
// surrounding blanks) is normalised by a redirect that keeps every other
// parameter, token included, untouched; an invalid or reserved id, or a repeated
// room parameter, is a 404 page; a valid one is served by the shell with the query intact.
func (p *pageHelpers) join(w http.ResponseWriter, r *http.Request) {
	raw := r.URL.RawQuery
	if raw == "" {
		redirectLocal(w, r, "/")
		return
	}
	var (
		parts   = strings.Split(raw, "&")
		roomAt  = -1
		roomVal string
	)
	for i, part := range parts {
		k, v, _ := strings.Cut(part, "=")
		if dk, err := url.QueryUnescape(k); err != nil || dk != "room" {
			continue
		}
		if roomAt >= 0 {
			p.notFoundPage(w, r) // two room parameters: ambiguous
			return
		}
		dv, err := url.QueryUnescape(v)
		if err != nil {
			p.notFoundPage(w, r)
			return
		}
		roomAt, roomVal = i, dv
	}
	if roomAt < 0 {
		redirectLocal(w, r, "/")
		return
	}
	norm := strings.ReplaceAll(strings.TrimSpace(roomVal), " ", "-")
	if !protocol.IsMainRoomID(norm) {
		p.notFoundPage(w, r)
		return
	}
	if norm != roomVal {
		parts[roomAt] = "room=" + norm // grammar-valid: nothing to escape
		redirectLocal(w, r, "/join?"+strings.Join(parts, "&"))
		return
	}
	p.Shell.ServeHTTP(w, r)
}

// --- END P1-T18 --------------------------------------------------------------

// --- BEGIN P1-T13: OIDC login, guarded pages, profile and service-token endpoints ---

const (
	// oidcLoginPath starts the OIDC code flow ("auth" is a reserved first segment).
	oidcLoginPath = "/auth/login"
	// oidcCallbackPath is the registered redirect URI path ([04] /auth/callback).
	oidcCallbackPath = "/auth/callback"
	// oidcErrorParam carries a registry error code back to the SPA after a failed login.
	oidcErrorParam = "auth_error"
)

// oidcGuardedPaths are the pages behind auth.oidc.required.
var oidcGuardedPaths = []string{"/", "/newcall", "/activeRooms", "/customizeRoom"}

// OIDCPagesOptions are the collaborators of RegisterOIDCPages.
type OIDCPagesOptions struct {
	// OIDC is the relying party; nil when OIDC is off (then /auth/* is not
	// registered, the guards never redirect and /oidcIdentity answers locked:false).
	// RegisterOIDCPages refuses a nil value while auth.oidc.enabled is true.
	OIDC *auth.OIDC
	// Sessions seals and opens the session cookie (required; the manager of HostAuth).
	Sessions *auth.SessionManager
	// Tokens issues the createRoom, identity and presenter service tokens (required).
	Tokens *auth.ServiceTokens
	// Config returns the live configuration (required).
	Config func() *config.Config
	// Shell serves a guarded page once the guard let the request through: the
	// web handler (required).
	Shell http.Handler
	// ServiceTokenMiddleware wraps /createRoomToken, /oidcPresenterToken and
	// /oidcIdentity: the `service_tokens` rate class. Required and non-empty.
	ServiceTokenMiddleware []Middleware
	// FlowMiddleware wraps /auth/login and /auth/callback: the `login` rate
	// class, which also bounds the single-use state memory of the callback.
	// Required and non-empty when OIDC is set.
	FlowMiddleware []Middleware
	// PublicURL is server.public_url: its origin is a trusted Origin besides the request host.
	PublicURL string
	// Logger is the redacting logger; nil means slog.Default.
	Logger *slog.Logger
}

// OIDCPages is the registered set of OIDC endpoints.
type OIDCPages struct {
	o            OIDCPagesOptions
	publicOrigin string
}

// RegisterOIDCPages registers on rt.Pages: GET /auth/login and GET /auth/callback
// (when o.OIDC is set), GET /profile, GET /createRoomToken, /oidcPresenterToken and
// /oidcIdentity, and the guards of "/", "/newcall", "/activeRooms" and
// "/customizeRoom" (GET and HEAD), which hand the request to o.Shell. Pass
// (*OIDCPages).LogoutRedirect as HostAuthOptions.LogoutRedirect to get the
// end-session redirect on /logout.
func RegisterOIDCPages(rt *Router, o OIDCPagesOptions) (*OIDCPages, error) {
	if o.Sessions == nil || o.Tokens == nil || o.Config == nil || o.Shell == nil {
		return nil, errors.New("api: oidc pages: Sessions, Tokens, Config and Shell are required")
	}
	if len(o.ServiceTokenMiddleware) == 0 {
		return nil, errors.New("api: oidc pages: ServiceTokenMiddleware (service_tokens rate limit) is required")
	}
	if o.OIDC != nil && len(o.FlowMiddleware) == 0 {
		return nil, errors.New("api: oidc pages: FlowMiddleware (login rate limit) is required")
	}
	if c := o.Config(); c != nil && c.Auth.OIDC.Enabled && o.OIDC == nil {
		return nil, errors.New("api: oidc pages: auth.oidc.enabled needs an OIDC relying party")
	}
	if o.Logger == nil {
		o.Logger = slog.Default()
	}
	p := &OIDCPages{o: o}
	if u, err := url.Parse(o.PublicURL); err == nil && u.Scheme != "" && u.Host != "" {
		p.publicOrigin = u.Scheme + "://" + u.Host
	}
	if o.OIDC != nil {
		flow := rt.Pages.With(o.FlowMiddleware...)
		flow.Get(oidcLoginPath, p.login)
		flow.Get(oidcCallbackPath, p.callback)
	}
	rt.Pages.Get("/profile", p.profile)
	tok := rt.Pages.With(o.ServiceTokenMiddleware...)
	tok.Get("/createRoomToken", p.createRoomToken)
	tok.Get("/oidcPresenterToken", p.presenterToken)
	tok.Get("/oidcIdentity", p.identity)
	for _, path := range oidcGuardedPaths {
		rt.Pages.Get(path, p.guard)
		rt.Pages.Head(path, p.guard)
	}
	// The guard also runs before routing, on the decoded path, because the web
	// fallback serves spellings chi does not route to the guarded handlers
	// (a trailing slash, a percent-encoded path).
	rt.pre = append(rt.pre, p.preRoute)
	return p, nil
}

// session returns the session of the request, sliding its cookie into w.
func (p *OIDCPages) session(w http.ResponseWriter, r *http.Request) (auth.Session, bool) {
	s, ok := p.o.Sessions.FromRequest(r)
	if !ok {
		return auth.Session{}, false
	}
	if n, v, renewed := p.o.Sessions.Renew(s); renewed {
		http.SetCookie(w, p.o.Sessions.Cookie(v, n))
		s = n
	}
	return s, true
}

// sameOrigin is the gate of the session-reading endpoints, the one of /logout: a
// request a browser marks cross-site or same-site, or whose Origin is neither the
// request's own nor server.public_url, is refused. No header at all (curl, typed
// URL) passes. None of the endpoints here is a POST; they are GETs that read the
// session cookie, so the check keeps a cross-site page from using it.
func (p *OIDCPages) sameOrigin(r *http.Request) bool {
	switch r.Header.Get("Sec-Fetch-Site") {
	case "cross-site", "same-site":
		return false
	}
	origin := r.Header.Get("Origin")
	if origin == "" || origin == p.publicOrigin {
		return true
	}
	u, err := url.Parse(origin)
	return err == nil && u.Host != "" && u.Host == r.Host
}

// guard serves the guarded pages: with auth.oidc.required and no OIDC session the
// browser is sent to the login with the page as return target. It is a
// navigation guard: the bundle itself is public, the APIs stay protected by the
// session and the connect token. The paths are matched as web.Handler serves
// them (exact and with one trailing slash; it is case-sensitive, refuses a
// double slash and does not serve /index.html).
//
// A request that carries exactly one auth_error parameter whose value is a
// registry error code passes: it is where a refused login lands, and sending it
// back to the login would loop (login -> IdP SSO -> refusal -> page -> login).
// It only lets the SPA shell show the error; no other value is a pass.
func (p *OIDCPages) guard(w http.ResponseWriter, r *http.Request) {
	if p.allow(w, r) {
		p.o.Shell.ServeHTTP(w, r)
	}
}

// preRoute applies the guard to every spelling of a guarded page, whichever
// handler would have served it.
func (p *OIDCPages) preRoute(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if (r.Method == http.MethodGet || r.Method == http.MethodHead) && isGuardedPath(r.URL.Path) && !p.allow(w, r) {
			return
		}
		next.ServeHTTP(w, r)
	})
}

func isGuardedPath(path string) bool {
	if len(path) > 1 {
		path = strings.TrimSuffix(path, "/")
	}
	return slices.Contains(oidcGuardedPaths, path)
}

// allow reports whether the request may reach the page; when it may not, the
// response (redirect or 503) has been written.
func (p *OIDCPages) allow(w http.ResponseWriter, r *http.Request) bool {
	c := p.o.Config()
	if c == nil || !c.Auth.OIDC.Enabled || !c.Auth.OIDC.Required {
		return true
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Add("Vary", "Cookie")
	if p.o.OIDC == nil {
		WriteError(w, r, protocol.CodeServerUnavailable, "Login is unavailable.", nil)
		return false
	}
	if oidcLoginFailureLanding(r) {
		return true
	}
	if s, ok := p.session(w, r); !ok || s.Principal.Source != auth.SourceOIDC {
		redirectLocal(w, r, oidcLoginPath+"?returnTo="+url.QueryEscape(r.URL.RequestURI()))
		return false
	}
	return true
}

func oidcLoginFailureLanding(r *http.Request) bool {
	if r.URL.Path != "/" { // the only landing of loginFailed; the other pages stay guarded
		return false
	}
	v := r.URL.Query()[oidcErrorParam]
	return len(v) == 1 && protocol.ErrorCode(v[0]).Valid()
}

// stripAuthError removes the auth_error parameter from a local return target, so
// that a refused login never returns to a landing page that would repeat it.
func stripAuthError(dest string) string {
	u, err := url.Parse(dest)
	if err != nil {
		return "/"
	}
	q := u.Query()
	if _, has := q[oidcErrorParam]; !has {
		return dest
	}
	q.Del(oidcErrorParam)
	u.RawQuery = q.Encode()
	return u.String()
}

// login starts the code flow: the state cookie is set and the browser goes to the IdP.
func (p *OIDCPages) login(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	dest, _ := SafeLocalPath(r.URL.Query().Get("returnTo"))
	dest = stripAuthError(dest)
	authURL, cookie, err := p.o.OIDC.Begin(dest)
	switch {
	case errors.Is(err, auth.ErrOIDCNotReady):
		WriteError(w, r, protocol.CodeServerUnavailable, "Login is unavailable. Try again shortly.", nil, WithRetryAfter(5*time.Second))
		return
	case err != nil:
		WriteErrorFrom(w, r, p.o.Logger, err)
		return
	}
	http.SetCookie(w, cookie)
	http.Redirect(w, r, authURL, http.StatusFound)
}

func oidcFailureCode(err error) protocol.ErrorCode {
	switch {
	case errors.Is(err, auth.ErrOIDCForbidden):
		return protocol.CodeAuthForbidden
	case errors.Is(err, auth.ErrOIDCNotReady):
		return protocol.CodeServerUnavailable
	}
	return protocol.CodeAuthUnauthorized
}

// callback is the redirect URI. The state cookie is cleared whatever happens (it
// is single-use); a failure goes to "/" with a registry code and never reflects
// anything the provider sent.
func (p *OIDCPages) callback(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	log := logging.FromContext(r.Context(), p.o.Logger)
	res, err := p.o.OIDC.Complete(r.Context(), r)
	http.SetCookie(w, p.o.OIDC.ClearStateCookie())
	if err != nil {
		p.loginFailed(w, r, oidcFailureCode(err), err.Error())
		return
	}
	// Build the session first: a principal that does not fit in a cookie must not
	// look logged in.
	sess, val, err := p.o.Sessions.New(res.Principal)
	if err != nil {
		p.loginFailed(w, r, protocol.CodeAuthForbidden, "session")
		return
	}
	if old, had := p.o.Sessions.FromRequest(r); had {
		p.o.Sessions.Revoke(old) // rotate: the id above is new
	}
	http.SetCookie(w, p.o.Sessions.Cookie(val, sess))
	dest, _ := SafeLocalPath(res.ReturnTo) // the cookie is sealed, but the redirect target is checked again
	log.InfoContext(r.Context(), "oidc login succeeded", slog.Any("principal", res.Principal))
	http.Redirect(w, r, dest, http.StatusFound)
}

// loginFailed sends the browser home with the registry code of the failure.
func (p *OIDCPages) loginFailed(w http.ResponseWriter, r *http.Request, code protocol.ErrorCode, reason string) {
	logging.FromContext(r.Context(), p.o.Logger).InfoContext(r.Context(), "oidc login failed",
		logging.ErrCode(code), slog.String("reason", reason))
	http.Redirect(w, r, "/?"+oidcErrorParam+"="+url.QueryEscape(string(code)), http.StatusFound)
}

// LogoutRedirect is HostAuthOptions.LogoutRedirect: an OIDC session goes to the
// provider's end-session endpoint when it has one (the local session is already
// revoked by /logout); anything else goes to "/".
func (p *OIDCPages) LogoutRedirect(_ http.ResponseWriter, _ *http.Request, s auth.Session) (string, bool) {
	c := p.o.Config()
	if p.o.OIDC == nil || c == nil || s.Principal.Source != auth.SourceOIDC {
		return "", false
	}
	u, err := url.Parse(c.Auth.OIDC.RedirectURL)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", false
	}
	return p.o.OIDC.EndSessionURL(u.Scheme + "://" + u.Host + "/")
}

type oidcProfileResponse struct {
	Name   string `json:"name,omitempty"`
	Email  string `json:"email,omitempty"`
	Source string `json:"source"`
}

// profile answers the identity of the session: the display name and the verified
// email (never the subject, tokens or room lists).
func (p *OIDCPages) profile(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !p.sameOrigin(r) {
		WriteError(w, r, protocol.CodeAuthForbidden, "Cross-origin request refused.", nil)
		return
	}
	s, ok := p.session(w, r)
	if !ok {
		WriteError(w, r, protocol.CodeAuthUnauthorized, "Not logged in.", nil)
		return
	}
	writeHostJSON(w, http.StatusOK, oidcProfileResponse{Name: s.Principal.Name, Email: s.Principal.Email, Source: string(s.Principal.Source)})
}

// tokenRequest runs the checks every service-token endpoint shares and returns
// the live config. It has already answered when ok is false.
func (p *OIDCPages) tokenRequest(w http.ResponseWriter, r *http.Request) (*config.Config, bool) {
	w.Header().Set("Cache-Control", "no-store")
	if !p.sameOrigin(r) {
		WriteError(w, r, protocol.CodeAuthForbidden, "Cross-origin request refused.", nil)
		return nil, false
	}
	c := p.o.Config()
	if c == nil {
		WriteError(w, r, protocol.CodeServerUnavailable, "", nil)
		return nil, false
	}
	return c, true
}

// roomParam reads and validates the `room` query parameter (main room ids only).
func oidcRoomParam(w http.ResponseWriter, r *http.Request) (string, bool) {
	q := r.URL.Query()
	room := q.Get("room")
	if len(q["room"]) != 1 || !protocol.IsMainRoomID(room) {
		WriteError(w, r, protocol.CodeRoomInvalidID, "Invalid room id.", nil)
		return "", false
	}
	return room, true
}

type createRoomTokenResponse struct {
	Required bool    `json:"required"`
	Token    *string `json:"token"`
}

type nullableTokenResponse struct {
	Token *string `json:"token"`
}

type oidcIdentityResponse struct {
	Locked bool   `json:"locked"`
	Name   string `json:"name,omitempty"`
	Token  string `json:"token,omitempty"`
}

// createRoomToken issues the room-bound createRoom token when the session may
// create the room under access.host_protected; required:false when creation is
// not restricted; 403 with the same body shape otherwise ([04]).
func (p *OIDCPages) createRoomToken(w http.ResponseWriter, r *http.Request) {
	c, ok := p.tokenRequest(w, r)
	if !ok {
		return
	}
	room, ok := oidcRoomParam(w, r)
	if !ok {
		return
	}
	if !c.Access.HostProtected {
		writeHostJSON(w, http.StatusOK, createRoomTokenResponse{})
		return
	}
	s, has := p.session(w, r)
	if !has || !p.mayCreate(s.Principal, room, c) {
		writeHostJSON(w, http.StatusForbidden, createRoomTokenResponse{Required: true})
		return
	}
	tok, _, err := p.o.Tokens.IssueCreateRoom(room)
	if err != nil {
		WriteErrorFrom(w, r, p.o.Logger, err)
		return
	}
	writeHostJSON(w, http.StatusOK, createRoomTokenResponse{Required: true, Token: &tok})
}

// mayCreate applies the room-creation policy to a session principal; the
// presenter flag of an OIDC identity is re-evaluated against the live list.
func (p *OIDCPages) mayCreate(pr auth.Principal, room string, c *config.Config) bool {
	switch pr.Source {
	case auth.SourceOIDC:
		if p.o.OIDC != nil {
			pr.Presenter = p.o.OIDC.IsPresenter(pr)
		}
	case auth.SourceHostUser:
		if !pr.AllowsRoom(room) {
			return false
		}
	}
	return auth.CanCreateRoom(pr, auth.RoomPolicy{Room: room, HostProtected: true, AllowCreateForAuthUsers: c.Access.AllowCreateForAuthUsers})
}

// presenterToken issues the room-bound presenter token to an OIDC session listed
// in auth.presenters (verified email, sub or "*"); {token:null} otherwise.
func (p *OIDCPages) presenterToken(w http.ResponseWriter, r *http.Request) {
	if _, ok := p.tokenRequest(w, r); !ok {
		return
	}
	room, ok := oidcRoomParam(w, r)
	if !ok {
		return
	}
	s, has := p.session(w, r)
	if !has || p.o.OIDC == nil || !p.o.OIDC.IsPresenter(s.Principal) {
		writeHostJSON(w, http.StatusOK, nullableTokenResponse{})
		return
	}
	tok, _, err := p.o.Tokens.IssuePresenter(room, s.Principal)
	if err != nil {
		WriteErrorFrom(w, r, p.o.Logger, err)
		return
	}
	writeHostJSON(w, http.StatusOK, nullableTokenResponse{Token: &tok})
}

// identity returns the verified name and its identity token when auth.oidc.lock_name
// is on and the session is an OIDC session with a name.
func (p *OIDCPages) identity(w http.ResponseWriter, r *http.Request) {
	c, ok := p.tokenRequest(w, r)
	if !ok {
		return
	}
	s, has := p.session(w, r)
	if !has || !c.Auth.OIDC.LockName || s.Principal.Source != auth.SourceOIDC || s.Principal.Name == "" {
		writeHostJSON(w, http.StatusOK, oidcIdentityResponse{})
		return
	}
	pr := s.Principal
	pr.LockName = true
	tok, _, err := p.o.Tokens.IssueIdentity(pr)
	if err != nil {
		WriteErrorFrom(w, r, p.o.Logger, err)
		return
	}
	writeHostJSON(w, http.StatusOK, oidcIdentityResponse{Locked: true, Name: pr.Name, Token: tok})
}

// --- END P1-T13 --------------------------------------------------------------
