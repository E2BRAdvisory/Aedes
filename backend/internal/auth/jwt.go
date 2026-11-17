package auth

// jwt.go is the peer-JWT half of 01 section 4.1 and 4.3: verification of
// HS256 tokens minted by Aedes (HKDF "jwt-peer" subkey) and of RS256 tokens of
// an external issuer (auth.jwt.jwks_url), and issuance of HS256 tokens
// (POST /api/v1/token). The JWKS cache and its HTTP fetch live in jwt_jwks.go.
//
// Rules this file enforces for every token, whatever its origin:
//
//   - the algorithm that is accepted follows the CONFIGURATION, never the
//     token: HS256 always, RS256 only when a JWKS URL is configured. The header
//     "alg" only picks one of those two; "none", every other algorithm and an
//     RS256 token without a JWKS are rejected. The key is chosen from a constant
//     (Keyring.Key(PurposeJWTPeer)) or from the JWKS by kid, so an HS256 token
//     "signed" with the public key of the issuer cannot verify (HS/RS confusion);
//   - a token above 4 KiB is rejected before any decoding; a CryptoJS token of
//     the legacy MiroTalk format is recognised and rejected with its own error;
//   - exp is required; exp, nbf and iat are checked with a 30 s leeway on an
//     injectable clock; aud must contain the configured audience and iss must
//     match;
//   - the "typ" claim: Aedes-issued HS256 tokens must carry
//     PurposeJWTPeer.TokenType(); an unknown typ or the typ of another purpose
//     is an error (never a panic). RS256 tokens of an external issuer do not
//     carry it (Keycloak sets typ "Bearer"): the rule 01 4.3 leaves them
//     unspecified, so typ is NOT applied to them and trust rests on a signature
//     by the configured JWKS plus mandatory iss and aud;
//   - no error and no log line ever carries the token, a claim value or a key.
//
// The HS256 primitives (TokenClaims, signHS256, verifyHS256) are shared by the
// other purpose tokens (service tokens, API tokens, breakout tickets): they hold
// the algorithm, size, clock, aud/iss and typ logic in one place.

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/golang-jwt/jwt/v5"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

const (
	// JWTMaxTokenBytes is the longest token that is parsed at all: anything above
	// is refused before it is decoded.
	JWTMaxTokenBytes = 4096
	// JWTLeeway is the clock skew tolerated on exp, nbf and iat.
	JWTLeeway = 30 * time.Second
	// JWTSelfIssuer is the iss of every token minted by Aedes (HS256). The
	// auth.jwt.issuer setting is the issuer of EXTERNAL RS256 tokens only.
	JWTSelfIssuer = "aedes"
	// JWTDefaultScope is the scope claim of a token issued without one.
	JWTDefaultScope = "join"

	jwtDefaultTTL    = time.Hour
	jwtDefaultMaxTTL = 7 * 24 * time.Hour
	jwtMaxRooms      = 100
	jwtSubjectMax    = 256
	jwtScopeMax      = 256
	jwtKidMax        = 128
	jwtJTIBytes      = 16

	// legacyTokenPrefix is base64("Salted__"): the first bytes of every
	// CryptoJS.AES.encrypt(...).toString() output, the MiroTalk token format.
	legacyTokenPrefix = "U2FsdGVkX1" // #nosec G101 -- the base64 of "Salted__", a format marker, not a credential

	algHS256 = "HS256"
	algRS256 = "RS256"
)

// Errors of verification and issuance. Match with errors.Is; none of them
// carries token content, a claim value, a key or a URL.
var (
	// ErrJWTTooLarge: the token is longer than JWTMaxTokenBytes.
	ErrJWTTooLarge = errors.New("auth: jwt: token too large")
	// ErrJWTLegacyFormat: the token is in the CryptoJS format of MiroTalk, which
	// embeds a password and is not accepted; the user needs a new token.
	ErrJWTLegacyFormat = errors.New("auth: jwt: legacy CryptoJS token format is not supported")
	// ErrJWTMalformed: not a JWT, or a header/claim that cannot be decoded.
	ErrJWTMalformed = errors.New("auth: jwt: malformed token")
	// ErrJWTAlgorithm: "none", an algorithm that is not enabled by the
	// configuration, or RS256 without a configured JWKS.
	ErrJWTAlgorithm = errors.New("auth: jwt: algorithm not allowed")
	// ErrJWTSignature: the signature does not verify.
	ErrJWTSignature = errors.New("auth: jwt: invalid signature")
	// ErrJWTExpired: exp is in the past (beyond the leeway).
	ErrJWTExpired = errors.New("auth: jwt: token expired")
	// ErrJWTNotYetValid: nbf or iat is in the future (beyond the leeway).
	ErrJWTNotYetValid = errors.New("auth: jwt: token not yet valid")
	// ErrJWTIssuer: iss is not the expected one (a missing iss is ErrJWTClaims).
	ErrJWTIssuer = errors.New("auth: jwt: wrong issuer")
	// ErrJWTAudience: aud does not contain the expected audience (a missing aud is ErrJWTClaims).
	ErrJWTAudience = errors.New("auth: jwt: wrong audience")
	// ErrJWTType: the typ claim is missing, unknown or of another purpose.
	ErrJWTType = errors.New("auth: jwt: wrong token type")
	// ErrJWTClaims: a required claim (exp, aud, iss, sub) is missing or a claim value is not acceptable.
	ErrJWTClaims = errors.New("auth: jwt: invalid claims")
	// ErrJWTUnknownKey: the kid of an RS256 token is not in the cached JWKS (Verify
	// does no I/O; VerifyContext may refresh the set).
	ErrJWTUnknownKey = errors.New("auth: jwt: unknown signing key")
	// ErrJWTConfig: NewPeerJWT was given an unusable configuration.
	ErrJWTConfig = errors.New("auth: jwt: invalid configuration")
	// ErrJWTSpec: Issue was given an unusable PeerTokenSpec.
	ErrJWTSpec = errors.New("auth: jwt: invalid token specification")
)

// errJWTKeyUnknown is the internal signal from the key function to the caller.
var errJWTKeyUnknown = errors.New("auth: jwt: kid not cached")

// JWTErrorCode maps an error of Verify/VerifyContext to the stable code a client
// may see: auth.token_expired for an expired token, auth.unauthorized for every
// other rejection. The legacy format is told apart by errors.Is(err,
// ErrJWTLegacyFormat) so that the caller can word the message.
func JWTErrorCode(err error) protocol.ErrorCode {
	if errors.Is(err, ErrJWTExpired) {
		return protocol.CodeAuthTokenExpired
	}
	return protocol.CodeAuthUnauthorized
}

// --- shared HS256 primitives ------------------------------------------------

// TokenClaims is the base of the claim set of every HS256 token of Aedes: the
// registered claims plus "typ", the purpose the token was minted for. A claim
// set embeds it (type X struct{ auth.TokenClaims; Room string `json:"room"` })
// and passes a pointer to signHS256 / verifyHS256. For verifyHS256 pass a fresh,
// zero claim set each time: the JSON decoder leaves claims that are absent from
// the token untouched.
type TokenClaims struct {
	jwt.RegisteredClaims
	// Type is the typ claim. signHS256 sets it from the purpose; verifyHS256 checks it.
	Type string `json:"typ"`
}

func (c *TokenClaims) tokenType() string     { return c.Type }
func (c *TokenClaims) setTokenType(t string) { c.Type = t }

// purposeClaims is satisfied by a pointer to any struct that embeds TokenClaims.
type purposeClaims interface {
	jwt.Claims
	tokenType() string
	setTokenType(string)
}

// hsVerifyParams are the checks verifyHS256 applies on top of signature,
// algorithm and typ.
type hsVerifyParams struct {
	// Audience is required in the aud claim; empty means a programming error.
	Audience string
	// Issuer is required as iss; empty means a programming error.
	Issuer string
	// Now is the clock; nil means time.Now.
	Now func() time.Time
}

// signHS256 signs claims as a compact HS256 JWT with the subkey of purpose,
// after setting claims' typ to purpose.TokenType(). The caller fills the
// registered claims (iss, aud, sub, exp, iat, jti). The key is taken from kr
// by the purpose argument, which must be a constant PurposeX; an unknown purpose
// is an error. A token longer than JWTMaxTokenBytes is not returned (it would be
// refused on verification).
//
//aedes:secret-result
func signHS256(kr *Keyring, purpose Purpose, claims purposeClaims) (string, error) {
	if kr == nil || !purpose.Valid() {
		return "", fmt.Errorf("%w: no key for the purpose", ErrJWTConfig)
	}
	claims.setTokenType(purpose.TokenType())
	key := kr.Key(purpose)
	defer clear(key)
	tok, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString(key)
	if err != nil {
		return "", fmt.Errorf("auth: sign jwt: %w", err)
	}
	if len(tok) > JWTMaxTokenBytes {
		return "", fmt.Errorf("%w: claims are too large", ErrJWTSpec)
	}
	return tok, nil
}

// verifyHS256 verifies token as an HS256 JWT of purpose and decodes its claims
// into claims. The key is the subkey of purpose (a constant of the caller, never
// anything read from the token). It checks, in this order: size, legacy format,
// shape, algorithm (HS256 only), signature, exp (required), nbf, iat, aud, iss
// (all with JWTLeeway), and finally that the typ claim is purpose.TokenType();
// a typ that is not a known purpose, or is the one of another purpose, is
// ErrJWTType. It returns only the errors above, never token content.
func verifyHS256(kr *Keyring, purpose Purpose, token string, claims purposeClaims, p hsVerifyParams) error {
	if kr == nil || !purpose.Valid() || p.Audience == "" || p.Issuer == "" {
		return fmt.Errorf("%w: verifier not usable", ErrJWTConfig)
	}
	hdr, err := inspectToken(token)
	if err != nil {
		return err
	}
	if hdr.Alg != algHS256 {
		return ErrJWTAlgorithm
	}
	key := kr.Key(purpose)
	defer clear(key)
	parser := jwt.NewParser(jwtParserOptions(algHS256, p.Audience, p.Issuer, p.Now)...)
	if _, err := parser.ParseWithClaims(token, claims, func(*jwt.Token) (any, error) { return key, nil }); err != nil {
		return mapJWTError(err)
	}
	if got, ok := ParsePurpose(claims.tokenType()); !ok || got != purpose {
		return ErrJWTType
	}
	return nil
}

func jwtParserOptions(alg, aud, iss string, now func() time.Time) []jwt.ParserOption {
	opts := []jwt.ParserOption{
		jwt.WithValidMethods([]string{alg}),
		jwt.WithStrictDecoding(),
		jwt.WithLeeway(JWTLeeway),
		jwt.WithExpirationRequired(),
		jwt.WithIssuedAt(),
		jwt.WithAudience(aud),
		jwt.WithIssuer(iss),
	}
	if now != nil {
		opts = append(opts, jwt.WithTimeFunc(now))
	}
	return opts
}

// mapJWTError translates a library error into this package's sentinels. The
// library message is dropped on purpose: it can quote parts of the token.
func mapJWTError(err error) error {
	switch {
	case errors.Is(err, errJWTKeyUnknown):
		return ErrJWTUnknownKey
	case errors.Is(err, jwt.ErrTokenSignatureInvalid):
		return ErrJWTSignature
	case errors.Is(err, jwt.ErrTokenExpired):
		return ErrJWTExpired
	case errors.Is(err, jwt.ErrTokenNotValidYet), errors.Is(err, jwt.ErrTokenUsedBeforeIssued):
		return ErrJWTNotYetValid
	case errors.Is(err, jwt.ErrTokenInvalidAudience):
		return ErrJWTAudience
	case errors.Is(err, jwt.ErrTokenInvalidIssuer):
		return ErrJWTIssuer
	case errors.Is(err, jwt.ErrTokenRequiredClaimMissing):
		return ErrJWTClaims
	case errors.Is(err, jwt.ErrTokenMalformed):
		return ErrJWTMalformed
	default:
		return ErrJWTSignature
	}
}

// jwtHeader is the part of the JOSE header that is looked at before parsing.
type jwtHeader struct {
	Alg  string          `json:"alg"`
	Kid  string          `json:"kid"`
	Crit json.RawMessage `json:"crit"`
}

// inspectToken is the gate every token passes first: size, legacy format, shape
// and a decodable header. It does no cryptography and no I/O. A header with
// "crit" is refused (RFC 7515 4.1.11: extensions we do not implement).
func inspectToken(token string) (jwtHeader, error) {
	var h jwtHeader
	if len(token) > JWTMaxTokenBytes {
		return h, ErrJWTTooLarge
	}
	if strings.HasPrefix(token, legacyTokenPrefix) {
		return h, ErrJWTLegacyFormat
	}
	for i := 0; i < len(token); i++ {
		c := token[i]
		if c != '.' && c != '-' && c != '_' && (c < '0' || c > '9') && (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') {
			return h, ErrJWTMalformed // one token, one spelling: no whitespace, padding or other bytes
		}
	}
	if strings.Count(token, ".") != 2 {
		return h, ErrJWTMalformed
	}
	first, _, _ := strings.Cut(token, ".")
	raw, err := base64.RawURLEncoding.DecodeString(first)
	if err != nil || json.Unmarshal(raw, &h) != nil || h.Crit != nil || len(h.Kid) > jwtKidMax {
		return jwtHeader{}, ErrJWTMalformed
	}
	return h, nil
}

// --- verified claims --------------------------------------------------------

// Claims are the verified claims of a peer token. Time fields are zero when the
// token does not carry them (only exp is mandatory).
type Claims struct {
	Issuer    string
	Subject   string // sub, as in the token (the Principal adds the "jwt:" prefix)
	Audience  []string
	Name      string
	Presenter bool
	Rooms     []string
	Scope     string
	ID        string // jti
	IssuedAt  time.Time
	NotBefore time.Time
	ExpiresAt time.Time
	// Algorithm is "HS256" (issued by Aedes) or "RS256" (external issuer).
	Algorithm string
}

// LogValue exposes the identifiers only: no name, no rooms.
func (c Claims) LogValue() slog.Value {
	return slog.GroupValue(
		slog.String("sub", c.Subject), slog.String("jti", c.ID), slog.String("alg", c.Algorithm),
		slog.Time("exp", c.ExpiresAt),
	)
}

// peerClaims is the wire form of a peer token.
type peerClaims struct {
	TokenClaims
	Name      string   `json:"name,omitempty"`
	Presenter bool     `json:"presenter,omitempty"`
	Rooms     []string `json:"rooms"`
	Scope     string   `json:"scope,omitempty"`
}

func validSubject(s string) bool {
	if s == "" || len(s) > jwtSubjectMax || !utf8.ValidString(s) {
		return false
	}
	return !strings.ContainsFunc(s, unicode.IsControl)
}

// validRoomPattern accepts what a room id may contain plus '*', up to the
// length of a room id: a pattern is never a regular expression.
func validRoomPattern(s string) bool {
	if s == "" || len(s) > protocol.RoomIDMaxLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == '*', c == '.', c == '_', c == '-', c >= '0' && c <= '9', c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z':
		default:
			return false
		}
	}
	return true
}

// claimsFromWire validates the content of an already authenticated token and
// builds the public forms. An empty or absent rooms claim yields no rooms (and
// so no access): a token never widens to "everything" by omission.
func claimsFromWire(w *peerClaims, alg string) (Principal, Claims, error) {
	if !validSubject(w.Subject) || len(w.Scope) > jwtScopeMax || len(w.Rooms) > jwtMaxRooms {
		return Principal{}, Claims{}, ErrJWTClaims
	}
	for _, r := range w.Rooms {
		if !validRoomPattern(r) {
			return Principal{}, Claims{}, ErrJWTClaims
		}
	}
	name := ""
	if w.Name != "" {
		n, err := protocol.NormalizeText(w.Name, protocol.TextOpts{Min: 1, Max: protocol.DisplayNameMaxLen})
		if err != nil {
			return Principal{}, Claims{}, ErrJWTClaims
		}
		name = n
	}
	c := Claims{
		Issuer: w.Issuer, Subject: w.Subject, Audience: slices.Clone([]string(w.Audience)), Name: name,
		Presenter: w.Presenter, Rooms: slices.Clone(w.Rooms), Scope: w.Scope, ID: w.ID, Algorithm: alg,
	}
	if w.ExpiresAt != nil {
		c.ExpiresAt = w.ExpiresAt.Time
	}
	if w.IssuedAt != nil {
		c.IssuedAt = w.IssuedAt.Time
	}
	if w.NotBefore != nil {
		c.NotBefore = w.NotBefore.Time
	}
	p := Principal{
		Subject: "jwt:" + w.Subject, Name: name, Presenter: w.Presenter,
		Rooms: slices.Clone(w.Rooms), Source: SourcePeerJWT,
	}
	return p, c, nil
}

// --- PeerJWT ----------------------------------------------------------------

// JWTOption customises NewPeerJWT.
type JWTOption func(*PeerJWT)

// WithJWTClock replaces time.Now (tests). The clock drives exp/nbf/iat checks,
// the iat/exp of issued tokens and the JWKS refresh throttle.
func WithJWTClock(now func() time.Time) JWTOption {
	return func(p *PeerJWT) {
		if now != nil {
			p.now = now
		}
	}
}

// WithJWKSHTTPClient replaces the HTTP client used to fetch the JWKS (tests, or
// a transport with a custom CA). The client MUST have a timeout.
func WithJWKSHTTPClient(c *http.Client) JWTOption {
	return func(p *PeerJWT) {
		if c != nil {
			p.jwksClient = c
		}
	}
}

// WithJWKSRefreshInterval sets the minimum time between two JWKS fetch attempts
// triggered by verification (default 30 s) and the age after which the cached set
// is refreshed even for a known kid (default 1 h).
func WithJWKSRefreshInterval(minBetween, maxAge time.Duration) JWTOption {
	return func(p *PeerJWT) {
		if minBetween > 0 {
			p.jwksMinInterval = minBetween
		}
		if maxAge > 0 {
			p.jwksMaxAge = maxAge
		}
	}
}

// WithJWTLogger sets the logger (default slog.Default()). Only the JWKS host and a
// fixed reason are ever logged.
func WithJWTLogger(l *slog.Logger) JWTOption {
	return func(p *PeerJWT) {
		if l != nil {
			p.log = l
		}
	}
}

// PeerJWT verifies and issues peer tokens (01 sections 4.1 and 4.3). It is safe
// for concurrent use. Build one per configuration snapshot.
//
// Revocation and de-duplication of tokens must be keyed by the jti claim, never
// by the token string or a hash of it: Verify accepts a single spelling of a
// token, but the identity of a token is its jti. auth.jwt.issuer has no effect
// without auth.jwt.jwks_url (it is the expected iss of RS256 tokens only).
//
// Where it may be called: Verify and Issue do no I/O and may run anywhere.
// VerifyContext and RefreshJWKS may fetch the JWKS over HTTP and must only be
// called from a request goroutine of the API layer (never from a RoomHub): the
// hub receives the resulting Principal, not a token.
type PeerJWT struct {
	keyring  *Keyring
	audience string
	issuer   string // expected iss of RS256 tokens (auth.jwt.issuer)
	ttl      time.Duration
	maxTTL   time.Duration
	now      func() time.Time
	log      *slog.Logger

	jwks            *jwksCache // nil: RS256 disabled
	jwksClient      *http.Client
	jwksMinInterval time.Duration
	jwksMaxAge      time.Duration
}

// NewPeerJWT builds a PeerJWT from auth.jwt and auth.token. Errors wrap
// ErrJWTConfig: no keyring, an empty audience, a JWKS URL that is not http(s), or
// a JWKS URL without auth.jwt.issuer (RS256 requires both iss and aud).
func NewPeerJWT(cfg config.AuthConfig, kr *Keyring, opts ...JWTOption) (*PeerJWT, error) {
	p := &PeerJWT{
		keyring: kr, audience: cfg.JWT.Audience, issuer: cfg.JWT.Issuer,
		ttl: cfg.JWT.TTL.Std(), maxTTL: cfg.Token.MaxTTL.Std(), now: time.Now, log: slog.Default(),
		jwksMinInterval: defaultJWKSMinInterval, jwksMaxAge: defaultJWKSMaxAge,
	}
	for _, o := range opts {
		o(p)
	}
	if kr == nil {
		return nil, fmt.Errorf("%w: no keyring", ErrJWTConfig)
	}
	if p.audience == "" {
		return nil, fmt.Errorf("%w: auth.jwt.audience is empty", ErrJWTConfig)
	}
	if p.ttl <= 0 {
		p.ttl = jwtDefaultTTL
	}
	if p.maxTTL <= 0 {
		p.maxTTL = jwtDefaultMaxTTL
	}
	if cfg.JWT.JWKSURL != "" {
		u, err := url.Parse(cfg.JWT.JWKSURL)
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" {
			return nil, fmt.Errorf("%w: auth.jwt.jwks_url is not an http(s) URL", ErrJWTConfig)
		}
		if p.issuer == "" {
			return nil, fmt.Errorf("%w: auth.jwt.issuer is required with auth.jwt.jwks_url", ErrJWTConfig)
		}
		client := p.jwksClient
		if client == nil {
			client = newJWKSClient()
		}
		p.jwks = newJWKSCache(cfg.JWT.JWKSURL, client, p.now, p.jwksMinInterval, p.jwksMaxAge, p.log)
	}
	return p, nil
}

// Verify checks token and returns the Principal the room domain will see and the
// verified claims. It does no I/O: for RS256 it uses the keys already cached,
// and an unknown kid is ErrJWTUnknownKey (VerifyContext refreshes). Errors are
// the ErrJWT* sentinels.
func (p *PeerJWT) Verify(token string) (Principal, Claims, error) {
	hdr, err := inspectToken(token)
	if err != nil {
		return Principal{}, Claims{}, err
	}
	w := &peerClaims{}
	switch hdr.Alg {
	case algHS256:
		if err := verifyHS256(p.keyring, PurposeJWTPeer, token, w, hsVerifyParams{Audience: p.audience, Issuer: JWTSelfIssuer, Now: p.now}); err != nil {
			return Principal{}, Claims{}, err
		}
	case algRS256:
		if p.jwks == nil {
			return Principal{}, Claims{}, ErrJWTAlgorithm
		}
		if hdr.Kid == "" {
			return Principal{}, Claims{}, ErrJWTMalformed
		}
		parser := jwt.NewParser(jwtParserOptions(algRS256, p.audience, p.issuer, p.now)...)
		_, err := parser.ParseWithClaims(token, w, func(t *jwt.Token) (any, error) {
			kid, _ := t.Header["kid"].(string)
			if key, ok := p.jwks.lookup(kid); ok {
				return key, nil
			}
			return nil, errJWTKeyUnknown
		})
		if err != nil {
			return Principal{}, Claims{}, mapJWTError(err)
		}
	default:
		return Principal{}, Claims{}, ErrJWTAlgorithm
	}
	return claimsFromWire(w, hdr.Alg)
}

// VerifyContext is Verify plus the I/O that RS256 may need: when the JWKS has
// never been loaded or the kid is unknown, the set is fetched and awaited; when
// the kid is cached but the set is older than the refresh age, the token is
// verified at once and the refresh runs in the background (see refreshBackground).
// Fetches are (at most one attempt per refresh interval, whatever the number
// of tokens or kids: a hostile kid costs nothing after the first attempt) and
// the verification is retried once. A failed fetch keeps the last good set and
// the answer is the one Verify gives with it. ctx bounds the fetch.
func (p *PeerJWT) VerifyContext(ctx context.Context, token string) (Principal, Claims, error) {
	hdr, err := inspectToken(token)
	if err != nil {
		return Principal{}, Claims{}, err
	}
	if hdr.Alg == algRS256 && p.jwks != nil && hdr.Kid != "" {
		if _, known := p.jwks.lookup(hdr.Kid); known {
			// Known kid: verify now with the cached key. An aged set is refreshed in
			// the background, never awaited by this request.
			if p.jwks.stale() {
				p.jwks.refreshBackground(ctx)
			}
			return p.Verify(token)
		}
		// Unknown kid or set never loaded: the answer depends on the fetch, wait for it.
		_ = p.jwks.refresh(ctx, false)
	}
	return p.Verify(token)
}

// RefreshJWKS fetches the JWKS now, ignoring the throttle (still one fetch at a
// time). Use it at start-up to fail early on a wrong URL, not per request. It
// returns nil when no JWKS is configured. On failure the last good set stays.
func (p *PeerJWT) RefreshJWKS(ctx context.Context) error {
	if p.jwks == nil {
		return nil
	}
	return p.jwks.refresh(ctx, true)
}

// PeerTokenSpec is the input of Issue.
type PeerTokenSpec struct {
	// Subject is the sub claim (for POST /api/v1/token, the username). Required.
	Subject string
	// Name is the display name; empty means Subject.
	Name string
	// Presenter marks a pre-authorised presenter for Rooms.
	Presenter bool
	// Rooms is the requested room allow-list. Empty means "the rooms the issuer
	// may use": AllowedRooms is copied into the token. A non-empty list must be
	// covered by AllowedRooms (every pattern matched by an allowed pattern), so a
	// host user can never mint a token wider than itself.
	Rooms []string
	// AllowedRooms is the allow-list of the principal that asks for the token
	// (the host user's allowed rooms, ["*"] for an unrestricted issuer). It is
	// required: with no allowed room no token is issued.
	AllowedRooms []string
	// TTL is the lifetime; zero means auth.jwt.ttl (1 h). It is clamped to
	// auth.token.max_ttl (7 d). Negative is an error.
	TTL time.Duration
	// Scope is the scope claim; empty means JWTDefaultScope.
	Scope string
}

// Issue mints an HS256 peer token (typ "jwt-peer", iss "aedes", aud from
// auth.jwt.audience) with claims {sub, name, presenter, rooms, exp, iat, jti,
// scope} and returns it with its expiry (second precision, as in the token). The
// rooms claim is always materialised and never empty; errors wrap ErrJWTSpec.
//
//aedes:secret-result
func (p *PeerJWT) Issue(spec PeerTokenSpec) (string, time.Time, error) {
	if !validSubject(spec.Subject) {
		return "", time.Time{}, fmt.Errorf("%w: subject", ErrJWTSpec)
	}
	name := spec.Name
	if name == "" {
		name = truncateName(spec.Subject)
	}
	name, err := protocol.NormalizeText(name, protocol.TextOpts{Min: 1, Max: protocol.DisplayNameMaxLen})
	if err != nil {
		return "", time.Time{}, fmt.Errorf("%w: name", ErrJWTSpec)
	}
	scope := spec.Scope
	if scope == "" {
		scope = JWTDefaultScope
	}
	if len(scope) > jwtScopeMax || strings.ContainsFunc(scope, unicode.IsControl) || !utf8.ValidString(scope) {
		return "", time.Time{}, fmt.Errorf("%w: scope", ErrJWTSpec)
	}
	rooms, err := resolveRooms(spec.Rooms, spec.AllowedRooms)
	if err != nil {
		return "", time.Time{}, err
	}
	ttl := spec.TTL
	switch {
	case ttl < 0:
		return "", time.Time{}, fmt.Errorf("%w: negative ttl", ErrJWTSpec)
	case ttl == 0:
		ttl = p.ttl
	}
	ttl = min(ttl, p.maxTTL)
	jti := make([]byte, jwtJTIBytes)
	if _, err := io.ReadFull(rand.Reader, jti); err != nil {
		return "", time.Time{}, fmt.Errorf("auth: issue jwt: random id: %w", err)
	}
	iat := p.now().UTC().Truncate(time.Second)
	exp := iat.Add(max(ttl, time.Second)).Truncate(time.Second)
	claims := &peerClaims{
		TokenClaims: TokenClaims{RegisteredClaims: jwt.RegisteredClaims{
			Issuer: JWTSelfIssuer, Subject: spec.Subject, Audience: jwt.ClaimStrings{p.audience},
			ExpiresAt: jwt.NewNumericDate(exp), IssuedAt: jwt.NewNumericDate(iat),
			ID: base64.RawURLEncoding.EncodeToString(jti),
		}},
		Name: name, Presenter: spec.Presenter, Rooms: rooms, Scope: scope,
	}
	tok, err := signHS256(p.keyring, PurposeJWTPeer, claims)
	if err != nil {
		return "", time.Time{}, err
	}
	return tok, exp, nil
}

// resolveRooms materialises the rooms claim: the requested list (which must be
// covered by allowed) or, when none is requested, a copy of allowed. The result
// is never empty, free of duplicates and made of valid patterns.
func resolveRooms(requested, allowed []string) ([]string, error) {
	if len(allowed) == 0 {
		return nil, fmt.Errorf("%w: the issuer has no allowed room", ErrJWTSpec)
	}
	src := requested
	if len(src) == 0 {
		src = allowed
	}
	if len(src) > jwtMaxRooms {
		return nil, fmt.Errorf("%w: too many rooms", ErrJWTSpec)
	}
	out := make([]string, 0, len(src))
	for i, r := range src {
		if !validRoomPattern(r) {
			return nil, fmt.Errorf("%w: rooms[%d] is not a valid room pattern", ErrJWTSpec, i)
		}
		if len(requested) > 0 && !coveredBy(allowed, r) {
			return nil, fmt.Errorf("%w: rooms[%d] is outside the allowed rooms", ErrJWTSpec, i)
		}
		if !slices.Contains(out, r) {
			out = append(out, r)
		}
	}
	return out, nil
}

// coveredBy reports whether every room the pattern r can match is matched by one
// of allowed. It matches allowed[i] against r with r's '*' taken as a literal
// character: a '*' in an allowed pattern is a wildcard, so the only way it can
// consume a '*' of r is by absorbing whatever r's wildcard stands for.
func coveredBy(allowed []string, r string) bool {
	for _, a := range allowed {
		if MatchRoomGlob(a, r) {
			return true
		}
	}
	return false
}

// truncateName cuts s to protocol.DisplayNameMaxLen code points for a display
// name derived from the subject, without leaving a combining mark orphaned at
// the cut. An explicit Name is never truncated (too long is an error).
func truncateName(s string) string {
	r := []rune(s)
	if len(r) <= protocol.DisplayNameMaxLen {
		return s
	}
	n := protocol.DisplayNameMaxLen
	for n > 0 && unicode.IsMark(r[n]) {
		n--
	}
	if n == 0 {
		n = protocol.DisplayNameMaxLen
	}
	return string(r[:n])
}
