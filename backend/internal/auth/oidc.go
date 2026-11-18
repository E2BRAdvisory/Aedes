package auth

// oidc.go implements the OpenID Connect authorization-code login (01 section
// 4.1, P1-T13): discovery with retry, PKCE (S256), a sealed single-use `oidc-state`
// cookie, ID-token verification and the mapping of the claims to a Principal.
//
// Trust boundaries. The only URL an operator supplies is the issuer. Every other
// endpoint (authorization, token, JWKS, end-session) comes from its discovery
// document and is checked (https, or http when the issuer itself is http; no
// credentials, no fragment) before use. Calls to the IdP go through one client with
// a timeout, a response-size limit and no redirects, so nothing beyond the
// discovered endpoints is ever contacted. The client secret is a config.Secret and
// reaches only the token request; codes, tokens and state values are never logged.
//
// I/O lives here, never in a hub: callers are HTTP handlers.

import (
	"context"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// OIDCStateCookieName is the name of the state cookie (01 section 4.3).
const OIDCStateCookieName = "oidc-state"

const (
	// OIDCStateTTL is the life of a login attempt (cookie and server-side replay memory).
	OIDCStateTTL = 10 * time.Minute

	oidcStateAAD       = "aedes/v1/oidc-state"
	oidcCallTimeout    = 15 * time.Second
	oidcClientTimeout  = 30 * time.Second
	oidcResponseMax    = 1 << 20 // bytes read from any IdP answer
	oidcReturnToMax    = 1024    // keeps the sealed cookie far below 4096 bytes
	oidcMaxUsedStates  = 100_000
	oidcBackoffMin     = time.Second
	oidcBackoffMax     = 5 * time.Minute
	oidcCodeMax        = 2048 // [04] /auth/callback code
	oidcStateParamMax  = 512
	oidcSubjectClaim   = 256
	oidcDefaultGroups  = "groups"
	oidcEmailMaxLength = 254
)

// OIDC errors. The cause of a failure at the IdP is deliberately not wrapped: the
// text of an IdP answer can echo a code or a token.
var (
	// ErrOIDCNotReady: discovery has not succeeded (yet).
	ErrOIDCNotReady = errors.New("auth: oidc provider not ready")
	// ErrOIDCState: the state cookie is missing, forged, expired, already used or
	// does not match the state parameter.
	ErrOIDCState = errors.New("auth: oidc state invalid")
	// ErrOIDCExchange: the IdP refused, or the code exchange or the ID token failed.
	ErrOIDCExchange = errors.New("auth: oidc exchange failed")
	// ErrOIDCForbidden: a verified identity outside allowed_domains or required_groups.
	ErrOIDCForbidden = errors.New("auth: oidc identity not allowed")
	// ErrOIDCConfig: unusable configuration.
	ErrOIDCConfig = errors.New("auth: invalid oidc configuration")

	errOIDCBodyTooLarge = errors.New("auth: oidc response too large")
	errOIDCRedirect     = errors.New("auth: oidc redirect refused")
)

// OIDCTimer waits for d and returns the channel that fires and a stop function
// (the injectable clock of the discovery retry).
type OIDCTimer func(d time.Duration) (<-chan time.Time, func())

// OIDCOption configures an OIDC.
type OIDCOption func(*OIDC)

// WithOIDCClock injects the time source (state expiry, ID-token expiry check).
func WithOIDCClock(now func() time.Time) OIDCOption {
	return func(o *OIDC) {
		if now != nil {
			o.now = now
		}
	}
}

// WithOIDCTimer injects the retry timer (tests).
func WithOIDCTimer(t OIDCTimer) OIDCOption {
	return func(o *OIDC) {
		if t != nil {
			o.timer = t
		}
	}
}

// WithOIDCLogger sets the (redacting) logger; nil keeps slog.Default.
func WithOIDCLogger(l *slog.Logger) OIDCOption {
	return func(o *OIDC) {
		if l != nil {
			o.log = l
		}
	}
}

type oidcProvider struct {
	oauth      oauth2.Config
	verifier   *oidc.IDTokenVerifier
	endSession string
}

// OIDC is the relying party. Safe for concurrent use.
type OIDC struct {
	cfg        config.OIDCConfig
	presenters []string
	aead       cipher.AEAD
	now        func() time.Time
	timer      OIDCTimer
	log        *slog.Logger
	client     *http.Client
	issuerHTTP bool
	// issuerHostPort is the issuer's host:port (default port made explicit);
	// endpointHosts are the extra bare host names auth.oidc.allowed_endpoint_hosts lists.
	issuerHostPort string
	endpointHosts  map[string]bool
	maxUsed        int
	statePath      string
	groupClaim     string
	domains        []string

	mu   sync.RWMutex
	prov *oidcProvider

	usedMu sync.Mutex
	used   map[[32]byte]struct{}
	queue  []oidcUsed

	runMu  sync.Mutex
	cancel context.CancelFunc
	done   chan struct{}
}

type oidcUsed struct {
	key   [32]byte
	until time.Time
}

// NewOIDC validates cfg and builds the relying party; call Start to begin
// discovery. presenters is auth.presenters ("*" = any OIDC identity).
func NewOIDC(cfg config.OIDCConfig, presenters []string, kr *Keyring, opts ...OIDCOption) (*OIDC, error) {
	if kr == nil {
		return nil, fmt.Errorf("%w: no keyring", ErrOIDCConfig)
	}
	iss, err := url.Parse(cfg.Issuer)
	if err != nil || (iss.Scheme != "https" && iss.Scheme != "http") || iss.Host == "" || iss.User != nil || iss.Fragment != "" {
		return nil, fmt.Errorf("%w: issuer", ErrOIDCConfig)
	}
	red, err := url.Parse(cfg.RedirectURL)
	if err != nil || (red.Scheme != "https" && red.Scheme != "http") || red.Host == "" || red.User != nil || !strings.HasPrefix(red.Path, "/") {
		return nil, fmt.Errorf("%w: redirect_url", ErrOIDCConfig)
	}
	if cfg.ClientID == "" || !cfg.ClientSecret.IsSet() {
		return nil, fmt.Errorf("%w: client credentials", ErrOIDCConfig)
	}
	if len(cfg.Scopes) == 0 {
		cfg.Scopes = []string{"openid", "profile", "email"}
	}
	if !slices.Contains(cfg.Scopes, "openid") {
		return nil, fmt.Errorf("%w: scopes must include openid", ErrOIDCConfig)
	}
	key := kr.Key(PurposeOIDCState)
	defer clear(key)
	aead, err := newAEAD(key)
	if err != nil {
		return nil, err
	}
	o := &OIDC{
		cfg: cfg, presenters: slices.Clone(presenters), aead: aead, now: time.Now, log: slog.Default(),
		issuerHTTP: iss.Scheme == "http", statePath: red.Path, groupClaim: cfg.GroupsClaim,
		used: make(map[[32]byte]struct{}), maxUsed: oidcMaxUsedStates,
		issuerHostPort: hostPort(iss), endpointHosts: map[string]bool{},
		timer: func(d time.Duration) (<-chan time.Time, func()) {
			t := time.NewTimer(d)
			return t.C, func() { t.Stop() }
		},
	}
	if o.groupClaim == "" {
		o.groupClaim = oidcDefaultGroups
	}
	for _, h := range cfg.AllowedEndpointHosts {
		if h = strings.ToLower(strings.TrimSpace(h)); h != "" {
			o.endpointHosts[h] = true
		}
	}
	for _, d := range cfg.AllowedDomains {
		if d = strings.ToLower(strings.TrimPrefix(strings.TrimSpace(d), "@")); d != "" {
			o.domains = append(o.domains, d)
		}
	}
	for _, opt := range opts {
		opt(o)
	}
	base, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		return nil, fmt.Errorf("%w: default transport", ErrOIDCConfig)
	}
	tr := base.Clone()
	tr.ResponseHeaderTimeout = oidcCallTimeout
	o.client = &http.Client{
		Transport: limitedTransport{rt: tr, max: oidcResponseMax},
		Timeout:   oidcClientTimeout,
		// Nothing beyond the discovered endpoints is ever contacted.
		CheckRedirect: func(*http.Request, []*http.Request) error { return errOIDCRedirect },
	}
	return o, nil
}

// Start launches the discovery goroutine. A failed discovery is not fatal: the
// goroutine retries with exponential backoff (1 s up to 5 min, jittered) until it
// succeeds, ctx ends or Close is called. Ready is false meanwhile. Start is
// idempotent.
func (o *OIDC) Start(ctx context.Context) {
	o.runMu.Lock()
	defer o.runMu.Unlock()
	if o.cancel != nil {
		return
	}
	ctx, o.cancel = context.WithCancel(ctx)
	o.done = make(chan struct{})
	go o.run(ctx, o.done)
}

// Close stops the discovery goroutine and waits for it.
func (o *OIDC) Close() {
	o.runMu.Lock()
	cancel, done := o.cancel, o.done
	o.runMu.Unlock()
	if cancel == nil {
		return
	}
	cancel()
	<-done
	o.client.CloseIdleConnections()
}

// Ready reports whether discovery succeeded: the readiness probe of the login.
func (o *OIDC) Ready() bool {
	o.mu.RLock()
	defer o.mu.RUnlock()
	return o.prov != nil
}

func (o *OIDC) provider() *oidcProvider {
	o.mu.RLock()
	defer o.mu.RUnlock()
	return o.prov
}

func (o *OIDC) run(ctx context.Context, done chan struct{}) {
	defer close(done)
	backoff := oidcBackoffMin
	for {
		err := o.discover(ctx)
		if err == nil {
			o.log.InfoContext(ctx, "oidc discovery succeeded", slog.String("issuer", o.cfg.Issuer))
			return
		}
		if ctx.Err() != nil {
			return
		}
		wait := jitter(backoff)
		o.log.WarnContext(ctx, "oidc discovery failed; retrying",
			slog.String("issuer", o.cfg.Issuer), slog.Duration("retry_in", wait), slog.String("reason", oidcReason(err)))
		ch, stop := o.timer(wait)
		select {
		case <-ch:
		case <-ctx.Done():
			stop()
			return
		}
		backoff = min(backoff*2, oidcBackoffMax)
	}
}

// jitter spreads d by +-20 %.
func jitter(d time.Duration) time.Duration {
	n, err := rand.Int(rand.Reader, big.NewInt(401))
	if err != nil {
		return d
	}
	return d * time.Duration(800+n.Int64()) / 1000
}

// oidcReason is a short, secret-free description of a discovery failure.
func oidcReason(err error) string {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, errOIDCBodyTooLarge):
		return "response too large"
	case errors.Is(err, errOIDCRedirect):
		return "redirect refused"
	case errors.Is(err, ErrOIDCConfig):
		return "endpoint rejected"
	}
	var ue *url.Error
	if errors.As(err, &ue) {
		return "unreachable"
	}
	return "invalid discovery document"
}

func (o *OIDC) discover(ctx context.Context) error {
	cctx, cancel := context.WithTimeout(oidc.ClientContext(ctx, o.client), oidcCallTimeout)
	defer cancel()
	p, err := oidc.NewProvider(cctx, o.cfg.Issuer)
	if err != nil {
		return fmt.Errorf("oidc discovery: %w", err)
	}
	var meta struct {
		JWKSURI    string `json:"jwks_uri"`
		EndSession string `json:"end_session_endpoint"`
	}
	if err := p.Claims(&meta); err != nil {
		return fmt.Errorf("oidc discovery claims: %w", err)
	}
	ep := p.Endpoint()
	for name, raw := range map[string]string{"authorization_endpoint": ep.AuthURL, "token_endpoint": ep.TokenURL, "jwks_uri": meta.JWKSURI} {
		if err := o.checkEndpoint(raw, true); err != nil {
			return fmt.Errorf("%w: %s", err, name)
		}
	}
	if err := o.checkEndpoint(meta.EndSession, false); err != nil {
		meta.EndSession = "" // an unusable end-session endpoint only turns logout local
	}
	prov := &oidcProvider{
		oauth: oauth2.Config{
			ClientID: o.cfg.ClientID, ClientSecret: o.cfg.ClientSecret.Reveal(), Endpoint: ep,
			RedirectURL: o.cfg.RedirectURL, Scopes: slices.Clone(o.cfg.Scopes),
		},
		verifier:   p.Verifier(&oidc.Config{ClientID: o.cfg.ClientID, Now: o.now}),
		endSession: meta.EndSession,
	}
	o.mu.Lock()
	o.prov = prov
	o.mu.Unlock()
	return nil
}

// hostPort returns the lower-case host:port of u with the scheme's default port made explicit.
func hostPort(u *url.URL) string {
	port := u.Port()
	if port == "" {
		port = "443"
		if u.Scheme == "http" {
			port = "80"
		}
	}
	return strings.ToLower(net.JoinHostPort(u.Hostname(), port))
}

// checkEndpoint accepts an https URL (http when the issuer is http) with a host,
// no credentials and no fragment, whose host is the issuer's (same host and
// port) or one listed in auth.oidc.allowed_endpoint_hosts (any port).
func (o *OIDC) checkEndpoint(raw string, required bool) error {
	if raw == "" {
		if required {
			return fmt.Errorf("%w: missing endpoint", ErrOIDCConfig)
		}
		return nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || u.Fragment != "" || (u.Scheme != "https" && (u.Scheme != "http" || !o.issuerHTTP)) {
		return fmt.Errorf("%w: endpoint", ErrOIDCConfig)
	}
	if hostPort(u) != o.issuerHostPort && !o.endpointHosts[strings.ToLower(u.Hostname())] {
		return fmt.Errorf("%w: endpoint host not allowed", ErrOIDCConfig)
	}
	return nil
}

// --- state cookie -----------------------------------------------------------

type oidcStateWire struct {
	Type     string `json:"typ"`
	State    string `json:"st"`
	Nonce    string `json:"n"`
	Verifier string `json:"v"`
	ReturnTo string `json:"rt"`
	Expires  int64  `json:"exp"`
}

func randomToken(n int) (string, error) {
	b := make([]byte, n)
	if _, err := io.ReadFull(rand.Reader, b); err != nil {
		return "", fmt.Errorf("auth: oidc random: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// Begin starts a login. returnTo must already be a safe local path (the caller
// validated it; a value that is not a path or is too long becomes "/"). It
// returns the IdP URL to redirect to and the sealed state cookie to set.
func (o *OIDC) Begin(returnTo string) (string, *http.Cookie, error) {
	prov := o.provider()
	if prov == nil {
		return "", nil, ErrOIDCNotReady
	}
	if returnTo == "" || len(returnTo) > oidcReturnToMax || returnTo[0] != '/' || strings.HasPrefix(returnTo, "//") ||
		strings.ContainsAny(returnTo, "\\\r\n") {
		returnTo = "/"
	}
	state, err := randomToken(32)
	if err != nil {
		return "", nil, err
	}
	nonce, err := randomToken(32)
	if err != nil {
		return "", nil, err
	}
	verifier := oauth2.GenerateVerifier()
	now := o.now().UTC()
	raw, err := json.Marshal(oidcStateWire{
		Type: PurposeOIDCState.TokenType(), State: state, Nonce: nonce, Verifier: verifier, ReturnTo: returnTo,
		Expires: now.Add(OIDCStateTTL).Unix(),
	})
	if err != nil {
		return "", nil, fmt.Errorf("auth: oidc seal: %w", err)
	}
	defer clear(raw)
	nonceBytes := make([]byte, o.aead.NonceSize(), o.aead.NonceSize()+len(raw)+o.aead.Overhead())
	if _, err := io.ReadFull(rand.Reader, nonceBytes); err != nil {
		return "", nil, fmt.Errorf("auth: oidc nonce: %w", err)
	}
	sealed := base64.RawURLEncoding.EncodeToString(o.aead.Seal(nonceBytes, nonceBytes, raw, []byte(oidcStateAAD)))
	cookie := &http.Cookie{
		Name: OIDCStateCookieName, Value: sealed, Path: o.statePath, MaxAge: int(OIDCStateTTL / time.Second),
		Expires:  now.Add(OIDCStateTTL),
		HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode,
	}
	authURL := prov.oauth.AuthCodeURL(state, oauth2.S256ChallengeOption(verifier), oidc.Nonce(nonce))
	return authURL, cookie, nil
}

// ClearStateCookie builds the Set-Cookie that deletes the state cookie.
func (o *OIDC) ClearStateCookie() *http.Cookie {
	return &http.Cookie{
		Name: OIDCStateCookieName, Value: "", Path: o.statePath, MaxAge: -1, Expires: time.Unix(0, 0),
		HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode,
	}
}

func (o *OIDC) openState(value string) (oidcStateWire, bool) {
	if value == "" || len(value) > 4096 {
		return oidcStateWire{}, false
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(value)
	ns := o.aead.NonceSize()
	if err != nil || len(raw) < ns+o.aead.Overhead() {
		return oidcStateWire{}, false
	}
	pt, err := o.aead.Open(nil, raw[:ns], raw[ns:], []byte(oidcStateAAD))
	if err != nil {
		return oidcStateWire{}, false
	}
	defer clear(pt)
	var w oidcStateWire
	if err := json.Unmarshal(pt, &w); err != nil || w.Type != PurposeOIDCState.TokenType() ||
		w.State == "" || w.Nonce == "" || w.Verifier == "" || !o.now().Before(time.Unix(w.Expires, 0)) {
		return oidcStateWire{}, false
	}
	return w, true
}

// consume marks a state as used and reports whether it was fresh. The memory
// holds at most oidcMaxUsedStates (100 000) live entries, each kept for
// OIDCStateTTL + 1 min; expired ones are swept first, and when it is still full
// the attempt is refused (fail closed). Only a callback that carries a valid
// state cookie, a matching state and a plausible code reaches it.
func (o *OIDC) consume(state string) bool {
	key := sha256.Sum256([]byte(state))
	now := o.now()
	o.usedMu.Lock()
	defer o.usedMu.Unlock()
	i := 0
	for i < len(o.queue) && !now.Before(o.queue[i].until) {
		delete(o.used, o.queue[i].key)
		i++
	}
	o.queue = append(o.queue[:0], o.queue[i:]...)
	if _, dup := o.used[key]; dup || len(o.used) >= o.maxUsed {
		return false
	}
	o.used[key] = struct{}{}
	o.queue = append(o.queue, oidcUsed{key: key, until: now.Add(OIDCStateTTL + time.Minute)})
	return true
}

// --- callback ---------------------------------------------------------------

// OIDCResult is a completed login.
type OIDCResult struct {
	// Principal is the verified identity (Source oidc).
	Principal Principal
	// ReturnTo is the local path stored by Begin; the caller re-validates it.
	ReturnTo string
}

// Complete finishes the login of the callback request r: it opens the state
// cookie, checks and consumes the state, exchanges the code with the PKCE
// verifier, verifies the ID token (signature, iss, aud, exp, nonce) and applies
// allowed_domains and required_groups. Errors wrap ErrOIDCState, ErrOIDCExchange,
// ErrOIDCForbidden or ErrOIDCNotReady and never carry IdP text.
func (o *OIDC) Complete(ctx context.Context, r *http.Request) (OIDCResult, error) {
	prov := o.provider()
	if prov == nil {
		return OIDCResult{}, ErrOIDCNotReady
	}
	c, err := r.Cookie(OIDCStateCookieName)
	if err != nil {
		return OIDCResult{}, fmt.Errorf("%w: no cookie", ErrOIDCState)
	}
	w, ok := o.openState(c.Value)
	if !ok {
		return OIDCResult{}, fmt.Errorf("%w: cookie", ErrOIDCState)
	}
	q := r.URL.Query()
	state := q.Get("state")
	if len(state) > oidcStateParamMax || subtle.ConstantTimeCompare([]byte(state), []byte(w.State)) != 1 {
		return OIDCResult{}, fmt.Errorf("%w: mismatch", ErrOIDCState)
	}
	code := q.Get("code")
	if q.Get("error") == "" && (code == "" || len(code) > oidcCodeMax) {
		return OIDCResult{}, fmt.Errorf("%w: no code", ErrOIDCExchange) // before taking a replay-memory entry
	}
	if !o.consume(w.State) {
		return OIDCResult{}, fmt.Errorf("%w: replay", ErrOIDCState)
	}
	if q.Get("error") != "" {
		return OIDCResult{}, fmt.Errorf("%w: refused by the provider", ErrOIDCExchange)
	}
	if code == "" || len(code) > oidcCodeMax {
		return OIDCResult{}, fmt.Errorf("%w: no code", ErrOIDCExchange)
	}
	cctx, cancel := context.WithTimeout(oidc.ClientContext(ctx, o.client), oidcCallTimeout)
	defer cancel()
	tok, err := prov.oauth.Exchange(cctx, code, oauth2.VerifierOption(w.Verifier))
	if err != nil {
		return OIDCResult{}, fmt.Errorf("%w: token request (%s)", ErrOIDCExchange, exchangeReason(err))
	}
	rawID, _ := tok.Extra("id_token").(string)
	if rawID == "" {
		return OIDCResult{}, fmt.Errorf("%w: no id_token", ErrOIDCExchange)
	}
	idt, err := prov.verifier.Verify(cctx, rawID)
	if err != nil {
		return OIDCResult{}, fmt.Errorf("%w: id_token", ErrOIDCExchange)
	}
	if subtle.ConstantTimeCompare([]byte(idt.Nonce), []byte(w.Nonce)) != 1 {
		return OIDCResult{}, fmt.Errorf("%w: nonce", ErrOIDCExchange)
	}
	var raw map[string]json.RawMessage
	if err := idt.Claims(&raw); err != nil {
		return OIDCResult{}, fmt.Errorf("%w: claims", ErrOIDCExchange)
	}
	p, err := o.principalFromClaims(idt.Issuer, idt.Subject, raw)
	if err != nil {
		return OIDCResult{}, err
	}
	return OIDCResult{Principal: p, ReturnTo: w.ReturnTo}, nil
}

func exchangeReason(err error) string {
	var re *oauth2.RetrieveError
	if errors.As(err, &re) && re.Response != nil {
		return fmt.Sprintf("status %d", re.Response.StatusCode)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "timeout"
	}
	return "failed"
}

// oidcBool reads email_verified: a boolean, or the string "true" some IdPs send.
type oidcBool bool

func (b *oidcBool) UnmarshalJSON(raw []byte) error {
	switch strings.ToLower(strings.Trim(string(raw), `" `)) {
	case "true":
		*b = true
	default:
		*b = false
	}
	return nil
}

func claimString(raw map[string]json.RawMessage, name string) string {
	var s string
	if v, ok := raw[name]; ok && json.Unmarshal(v, &s) == nil {
		return s
	}
	return ""
}

// claimStrings reads a claim that is a list of strings or a single string.
func claimStrings(raw map[string]json.RawMessage, name string) []string {
	v, ok := raw[name]
	if !ok {
		return nil
	}
	var list []string
	if json.Unmarshal(v, &list) == nil {
		return list
	}
	var one string
	if json.Unmarshal(v, &one) == nil && one != "" {
		return []string{one}
	}
	return nil
}

func (o *OIDC) principalFromClaims(iss, sub string, raw map[string]json.RawMessage) (Principal, error) {
	if sub == "" || len(sub) > oidcSubjectClaim || iss == "" {
		return Principal{}, fmt.Errorf("%w: subject", ErrOIDCExchange)
	}
	subject := "oidc:" + iss + "|" + sub
	if !validSubject(subject) {
		return Principal{}, fmt.Errorf("%w: subject", ErrOIDCExchange)
	}
	var verified oidcBool
	if v, ok := raw["email_verified"]; ok {
		_ = verified.UnmarshalJSON(v)
	}
	email := ""
	if e := strings.TrimSpace(claimString(raw, "email")); bool(verified) && validEmail(e) {
		email = e // only a verified address ever becomes part of the identity
	}
	if len(o.domains) > 0 {
		at := strings.LastIndexByte(email, '@')
		if email == "" || at < 0 || !slices.Contains(o.domains, strings.ToLower(email[at+1:])) {
			return Principal{}, fmt.Errorf("%w: domain", ErrOIDCForbidden)
		}
	}
	if len(o.cfg.RequiredGroups) > 0 {
		have := claimStrings(raw, o.groupClaim)
		if !slices.ContainsFunc(have, func(g string) bool { return slices.Contains(o.cfg.RequiredGroups, g) }) {
			return Principal{}, fmt.Errorf("%w: group", ErrOIDCForbidden)
		}
	}
	name := claimString(raw, "name")
	if strings.TrimSpace(name) == "" {
		name = claimString(raw, "preferred_username")
	}
	name = cleanDisplayName(name)
	p := Principal{
		Subject: subject, Name: name, Email: email, Source: SourceOIDC,
		LockName: o.cfg.LockName && name != "",
	}
	p.Presenter = o.IsPresenter(p)
	return p, nil
}

func validEmail(e string) bool {
	if e == "" || len(e) > oidcEmailMaxLength || !utf8.ValidString(e) || strings.Count(e, "@") != 1 ||
		strings.HasPrefix(e, "@") || strings.HasSuffix(e, "@") {
		return false
	}
	return !strings.ContainsFunc(e, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) })
}

func cleanDisplayName(s string) string {
	if r := []rune(s); len(r) > protocol.DisplayNameMaxLen*4 {
		s = string(r[:protocol.DisplayNameMaxLen*4])
	}
	if r := []rune(strings.TrimSpace(s)); len(r) > protocol.DisplayNameMaxLen {
		s = string(r[:protocol.DisplayNameMaxLen])
	}
	n, err := protocol.NormalizeText(s, protocol.TextOpts{Min: 1, Max: protocol.DisplayNameMaxLen})
	if err != nil {
		return ""
	}
	return n
}

// IsPresenter reports whether p, an OIDC principal, is listed in auth.presenters:
// "*" (any OIDC identity), its verified email (case-insensitive; Principal.Email
// is only ever set for a verified address) or its subject (the bare `sub` or the
// full "oidc:<iss>|<sub>" form).
func (o *OIDC) IsPresenter(p Principal) bool {
	if p.Source != SourceOIDC || p.Subject == "" {
		return false
	}
	bare := strings.TrimPrefix(p.Subject, "oidc:"+o.cfg.Issuer+"|")
	for _, e := range o.presenters {
		e = strings.TrimSpace(e)
		switch {
		case e == "":
		case e == "*":
			return true
		case p.Email != "" && strings.EqualFold(e, p.Email):
			return true
		case e == p.Subject || e == bare:
			return true
		}
	}
	return false
}

// EndSessionURL builds the RP-initiated logout URL when the provider advertises
// an end_session_endpoint. The ID token is not kept (the cookie would not hold
// it), so the request carries client_id and post_logout_redirect_uri instead of
// id_token_hint.
func (o *OIDC) EndSessionURL(postLogoutRedirect string) (string, bool) {
	prov := o.provider()
	if prov == nil || prov.endSession == "" {
		return "", false
	}
	u, err := url.Parse(prov.endSession)
	if err != nil {
		return "", false
	}
	q := u.Query()
	q.Set("client_id", o.cfg.ClientID)
	if postLogoutRedirect != "" {
		q.Set("post_logout_redirect_uri", postLogoutRedirect)
	}
	u.RawQuery = q.Encode()
	return u.String(), true
}

// --- bounded IdP transport --------------------------------------------------

type limitedTransport struct {
	rt  http.RoundTripper
	max int64
}

func (t limitedTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	resp, err := t.rt.RoundTrip(req)
	if err != nil {
		return nil, err //nolint:wrapcheck // transport errors pass through unchanged
	}
	if resp.ContentLength > t.max {
		_ = resp.Body.Close()
		return nil, errOIDCBodyTooLarge
	}
	resp.Body = &limitedBody{rc: resp.Body, left: t.max}
	return resp, nil
}

type limitedBody struct {
	rc   io.ReadCloser
	left int64
}

func (b *limitedBody) Read(p []byte) (int, error) {
	n, err := b.rc.Read(p)
	b.left -= int64(n)
	if b.left < 0 {
		return 0, errOIDCBodyTooLarge
	}
	return n, err //nolint:wrapcheck // io.EOF must pass through unchanged
}

func (b *limitedBody) Close() error { return b.rc.Close() }
