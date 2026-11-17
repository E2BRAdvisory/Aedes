package auth

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// --- helpers (prefix t10) ---------------------------------------------------

const t10Root = "t10-root-secret-0123456789abcdef-0123456789"

var t10Epoch = time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)

type t10Clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *t10Clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *t10Clock) Advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

func t10Keyring(t testing.TB, root string) *Keyring {
	t.Helper()
	k, err := NewKeyring(config.Secret(root))
	if err != nil {
		t.Fatalf("NewKeyring: %v", err)
	}
	return k
}

func t10Cfg(mut ...func(*config.AuthConfig)) config.AuthConfig {
	c := config.AuthConfig{
		JWT:   config.JWTConfig{Audience: "aedes", TTL: config.Duration(time.Hour)},
		Token: config.TokenConfig{MaxTTL: config.Duration(7 * 24 * time.Hour)},
	}
	for _, m := range mut {
		m(&c)
	}
	return c
}

func t10New(t testing.TB, clk *t10Clock, cfg config.AuthConfig, opts ...JWTOption) *PeerJWT {
	t.Helper()
	opts = append([]JWTOption{WithJWTClock(clk.Now), WithJWTLogger(slog.New(slog.DiscardHandler))}, opts...)
	p, err := NewPeerJWT(cfg, t10Keyring(t, t10Root), opts...)
	if err != nil {
		t.Fatalf("NewPeerJWT: %v", err)
	}
	return p
}

// t10Claims is a valid Aedes HS256 claim set at the clock's time, edited by mods.
func t10Claims(clk *t10Clock, mods ...func(jwt.MapClaims)) jwt.MapClaims {
	now := clk.Now()
	c := jwt.MapClaims{
		"iss": "aedes", "aud": "aedes", "sub": "alice", "name": "Alice", "presenter": true,
		"rooms": []string{"*"}, "scope": "join", "jti": "abc", "typ": "jwt-peer",
		"iat": now.Unix(), "exp": now.Add(time.Hour).Unix(),
	}
	for _, m := range mods {
		m(c)
	}
	return c
}

func t10HS(t testing.TB, key []byte, method jwt.SigningMethod, c jwt.MapClaims) string {
	t.Helper()
	s, err := jwt.NewWithClaims(method, c).SignedString(key)
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	return s
}

func t10PeerKey(t testing.TB) []byte { return t10Keyring(t, t10Root).Key(PurposeJWTPeer) }

func t10Seg(t testing.TB, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

var (
	t10RSAOnce sync.Once
	t10RSAKeys [3]*rsa.PrivateKey
)

// t10RSA returns three runtime-generated RSA keys: the private halves never touch the disk.
func t10RSA(t testing.TB, i int) *rsa.PrivateKey {
	t.Helper()
	t10RSAOnce.Do(func() {
		for n := range t10RSAKeys {
			k, err := rsa.GenerateKey(rand.Reader, 2048)
			if err != nil {
				panic(err)
			}
			t10RSAKeys[n] = k
		}
	})
	return t10RSAKeys[i]
}

func t10RS(t testing.TB, k *rsa.PrivateKey, kid string, c jwt.MapClaims) string {
	t.Helper()
	tok := jwt.NewWithClaims(jwt.SigningMethodRS256, c)
	if kid != "" {
		tok.Header["kid"] = kid
	}
	s, err := tok.SignedString(k)
	if err != nil {
		t.Fatalf("sign rs256: %v", err)
	}
	return s
}

const t10IdP = "https://idp.example.test/realms/aedes"

func t10RSClaims(clk *t10Clock, mods ...func(jwt.MapClaims)) jwt.MapClaims {
	return t10Claims(clk, append([]func(jwt.MapClaims){func(c jwt.MapClaims) {
		c["iss"] = t10IdP
		c["typ"] = "Bearer" // what Keycloak puts in the typ claim
	}}, mods...)...)
}

func t10JWKSBody(keys map[string]*rsa.PublicKey) []byte {
	var list []map[string]string
	for kid, k := range keys {
		list = append(list, map[string]string{
			"kty": "RSA", "kid": kid, "use": "sig", "alg": "RS256",
			"n": base64.RawURLEncoding.EncodeToString(k.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(k.E)).Bytes()),
		})
	}
	b, _ := json.Marshal(map[string]any{"keys": list})
	return b
}

// t10Server is a configurable JWKS endpoint.
type t10Server struct {
	*httptest.Server
	hits   atomic.Int32
	mu     sync.Mutex
	body   []byte
	status int
	delay  time.Duration
}

func t10NewServer(t testing.TB, keys map[string]*rsa.PublicKey) *t10Server {
	t.Helper()
	s := &t10Server{body: t10JWKSBody(keys), status: http.StatusOK}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.hits.Add(1)
		s.mu.Lock()
		body, status, delay := s.body, s.status, s.delay
		s.mu.Unlock()
		if delay > 0 {
			select {
			case <-time.After(delay):
			case <-r.Context().Done():
				return
			}
		}
		if status == http.StatusFound {
			http.Redirect(w, r, "/elsewhere", status)
			return
		}
		w.WriteHeader(status)
		_, _ = w.Write(body)
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *t10Server) set(body []byte, status int, delay time.Duration) {
	s.mu.Lock()
	s.body, s.status, s.delay = body, status, delay
	s.mu.Unlock()
}

func t10RSVerifier(t testing.TB, clk *t10Clock, srv *t10Server, opts ...JWTOption) *PeerJWT {
	t.Helper()
	return t10New(t, clk, t10Cfg(func(c *config.AuthConfig) {
		c.JWT.JWKSURL = srv.URL + "/certs"
		c.JWT.Issuer = t10IdP
	}), opts...)
}

func t10NoLeak(t *testing.T, err error, token string) {
	t.Helper()
	if err == nil {
		return
	}
	msg := err.Error()
	for _, seg := range strings.Split(token, ".") {
		if len(seg) >= 8 && strings.Contains(msg, seg) {
			t.Fatalf("error %q carries a token segment", msg)
		}
	}
}

// --- TestJWT: verification ---------------------------------------------------

func TestJWT(t *testing.T) {
	clk := &t10Clock{t: t10Epoch}
	p := t10New(t, clk, t10Cfg())
	key := t10PeerKey(t)
	good := t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk))

	t.Run("valid token", func(t *testing.T) {
		pr, c, err := p.Verify(good)
		if err != nil {
			t.Fatalf("Verify: %v", err)
		}
		if pr.Subject != "jwt:alice" || pr.Name != "Alice" || !pr.Presenter || pr.Source != SourcePeerJWT || pr.LockName {
			t.Fatalf("principal = %+v", pr)
		}
		if !pr.AllowsRoom("any-room") {
			t.Fatal(`rooms ["*"] must allow any room`)
		}
		if c.Subject != "alice" || c.ID != "abc" || c.Algorithm != "HS256" || c.Issuer != "aedes" ||
			!c.ExpiresAt.Equal(clk.Now().Add(time.Hour)) || !c.IssuedAt.Equal(clk.Now()) || c.Scope != "join" {
			t.Fatalf("claims = %+v", c)
		}
	})

	t.Run("the primitive refuses non-canonical spellings too", func(t *testing.T) {
		kr := t10Keyring(t, t10Root)
		c := &t10SvcClaims{}
		c.Issuer, c.Audience, c.ExpiresAt = JWTSelfIssuer, jwt.ClaimStrings{"aedes"}, jwt.NewNumericDate(clk.Now().Add(time.Minute))
		tok, err := signHS256(kr, PurposeAPI, c)
		if err != nil {
			t.Fatal(err)
		}
		prm := hsVerifyParams{Audience: "aedes", Issuer: JWTSelfIssuer, Now: clk.Now}
		if err := verifyHS256(kr, PurposeAPI, tok, &t10SvcClaims{}, prm); err != nil {
			t.Fatal(err)
		}
		if err := verifyHS256(kr, PurposeAPI, tok+"\n", &t10SvcClaims{}, prm); !errors.Is(err, ErrJWTMalformed) {
			t.Fatalf("newline: %v", err)
		}
	})

	t.Run("claims and principal share no memory", func(t *testing.T) {
		pr, c, err := p.Verify(good)
		if err != nil {
			t.Fatal(err)
		}
		pr.Rooms[0] = "x"
		if c.Rooms[0] != "*" {
			t.Fatal("Principal.Rooms aliases Claims.Rooms")
		}
	})

	rejects := []struct {
		name  string
		token func(t *testing.T) string
		want  error
	}{
		{"alg none", func(t *testing.T) string {
			return t10Seg(t, map[string]string{"alg": "none", "typ": "JWT"}) + "." + t10Seg(t, t10Claims(clk)) + "."
		}, ErrJWTAlgorithm},
		{"alg none with a signature part", func(t *testing.T) string {
			return t10Seg(t, map[string]string{"alg": "none"}) + "." + t10Seg(t, t10Claims(clk)) + ".AAAA"
		}, ErrJWTAlgorithm},
		{"alg lower case", func(t *testing.T) string {
			return t10Seg(t, map[string]string{"alg": "hs256"}) + "." + t10Seg(t, t10Claims(clk)) + ".AAAA"
		}, ErrJWTAlgorithm},
		{"alg HS384 with the right key", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS384, t10Claims(clk))
		}, ErrJWTAlgorithm},
		{"alg RS256 while no JWKS is configured", func(t *testing.T) string {
			return t10RS(t, t10RSA(t, 0), "k1", t10Claims(clk))
		}, ErrJWTAlgorithm},
		{"alg ES256", func(t *testing.T) string {
			return t10Seg(t, map[string]string{"alg": "ES256"}) + "." + t10Seg(t, t10Claims(clk)) + ".AAAA"
		}, ErrJWTAlgorithm},
		{"crit header", func(t *testing.T) string {
			return t10Seg(t, map[string]any{"alg": "HS256", "crit": []string{"exp"}}) + "." + t10Seg(t, t10Claims(clk)) + ".AAAA"
		}, ErrJWTMalformed},
		{"expired beyond leeway", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["exp"] = clk.Now().Add(-31 * time.Second).Unix() }))
		}, ErrJWTExpired},
		{"not yet valid beyond leeway (nbf)", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["nbf"] = clk.Now().Add(31 * time.Second).Unix() }))
		}, ErrJWTNotYetValid},
		{"issued in the future beyond leeway (iat)", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["iat"] = clk.Now().Add(31 * time.Second).Unix() }))
		}, ErrJWTNotYetValid},
		{"exp missing", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { delete(c, "exp") }))
		}, ErrJWTClaims},
		{"aud wrong", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["aud"] = "someone-else" }))
		}, ErrJWTAudience},
		{"aud missing", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { delete(c, "aud") }))
		}, ErrJWTClaims},
		{"iss wrong", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["iss"] = t10IdP }))
		}, ErrJWTIssuer},
		{"iss missing", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { delete(c, "iss") }))
		}, ErrJWTClaims},
		{"typ missing", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { delete(c, "typ") }))
		}, ErrJWTType},
		{"typ unknown", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["typ"] = "no-such-purpose" }))
		}, ErrJWTType},
		{"typ Bearer on an HS256 token", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["typ"] = "Bearer" }))
		}, ErrJWTType},
		{"typ of another purpose under the right key", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["typ"] = PurposeSvcIdentity.TokenType() }))
		}, ErrJWTType},
		{"token minted for another purpose (its own key and typ)", func(t *testing.T) string {
			k := t10Keyring(t, t10Root).Key(PurposeSvcIdentity)
			return t10HS(t, k, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["typ"] = PurposeSvcIdentity.TokenType() }))
		}, ErrJWTSignature},
		{"signed under another root secret", func(t *testing.T) string {
			k := t10Keyring(t, "another-root-secret-0123456789abcdef-012345").Key(PurposeJWTPeer)
			return t10HS(t, k, jwt.SigningMethodHS256, t10Claims(clk))
		}, ErrJWTSignature},
		{"payload tampered", func(t *testing.T) string {
			parts := strings.Split(good, ".")
			forged := t10Claims(clk, func(c jwt.MapClaims) { c["sub"] = "mallory" })
			return parts[0] + "." + t10Seg(t, forged) + "." + parts[2]
		}, ErrJWTSignature},
		{"HS256 keyed with the issuer public key (HS/RS confusion)", func(t *testing.T) string {
			pub := t10RSA(t, 0).PublicKey
			return t10HS(t, pub.N.Bytes(), jwt.SigningMethodHS256, t10Claims(clk))
		}, ErrJWTSignature},
		{"too large: garbage", func(t *testing.T) string { return strings.Repeat("A", JWTMaxTokenBytes+1) }, ErrJWTTooLarge},
		{"too large: a validly signed token", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["pad"] = strings.Repeat("x", JWTMaxTokenBytes) }))
		}, ErrJWTTooLarge},
		{"too large beats legacy", func(t *testing.T) string { return legacyTokenPrefix + strings.Repeat("A", JWTMaxTokenBytes) }, ErrJWTTooLarge},
		{"legacy CryptoJS token", func(t *testing.T) string { return "U2FsdGVkX1+3sJxXq3m0cB0xk9h0nqkO6k2vF3o4kS0=" }, ErrJWTLegacyFormat},
		{"legacy CryptoJS token, URL-encoded tail", func(t *testing.T) string { return "U2FsdGVkX1%2B3sJxXq3m0cB0xk9h0nqkO6k2vF3o4kS0%3D" }, ErrJWTLegacyFormat},
		{"trailing newline", func(t *testing.T) string { return good + "\n" }, ErrJWTMalformed},
		{"trailing CRLF in the signature", func(t *testing.T) string { return good[:len(good)-3] + "\r\n" + good[len(good)-3:] }, ErrJWTMalformed},
		{"padded signature", func(t *testing.T) string { return good + "=" }, ErrJWTMalformed},
		{"leading space", func(t *testing.T) string { return " " + good }, ErrJWTMalformed},
		{"non-canonical trailing bits of the signature", func(t *testing.T) string {
			// the last base64url char of a 32-byte signature carries 4 unused bits: flip one
			const a = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
			last := strings.IndexByte(a, good[len(good)-1])
			return good[:len(good)-1] + string(a[last^1])
		}, ErrJWTMalformed},
		{"empty", func(t *testing.T) string { return "" }, ErrJWTMalformed},
		{"no dots", func(t *testing.T) string { return "abcdef" }, ErrJWTMalformed},
		{"two segments", func(t *testing.T) string { return "aaaa.bbbb" }, ErrJWTMalformed},
		{"four segments", func(t *testing.T) string { return "aaaa.bbbb.cccc.dddd" }, ErrJWTMalformed},
		{"header not base64", func(t *testing.T) string { return "!!!.bbbb.cccc" }, ErrJWTMalformed},
		{"header not JSON", func(t *testing.T) string { return base64.RawURLEncoding.EncodeToString([]byte("nope")) + ".bbbb.cccc" }, ErrJWTMalformed},
		{"payload not JSON", func(t *testing.T) string {
			h := t10Seg(t, map[string]string{"alg": "HS256"})
			pl := base64.RawURLEncoding.EncodeToString([]byte("not json"))
			sig := hmac.New(sha256.New, key)
			sig.Write([]byte(h + "." + pl))
			return h + "." + pl + "." + base64.RawURLEncoding.EncodeToString(sig.Sum(nil))
		}, ErrJWTMalformed},
		{"sub missing", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { delete(c, "sub") }))
		}, ErrJWTClaims},
		{"sub with control characters", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["sub"] = "al\x00ice" }))
		}, ErrJWTClaims},
		{"sub too long", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["sub"] = strings.Repeat("a", jwtSubjectMax+1) }))
		}, ErrJWTClaims},
		{"name too long", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["name"] = strings.Repeat("n", protocol.DisplayNameMaxLen+1) }))
		}, ErrJWTClaims},
		{"room pattern with a path", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["rooms"] = []string{"../etc"} }))
		}, ErrJWTClaims},
		{"too many rooms", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) {
				r := make([]string, jwtMaxRooms+1)
				for i := range r {
					r[i] = fmt.Sprintf("room-%d", i)
				}
				c["rooms"] = r
			}))
		}, ErrJWTClaims},
		{"rooms of the wrong JSON type", func(t *testing.T) string {
			return t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { c["rooms"] = "*" }))
		}, ErrJWTMalformed},
	}
	for _, tc := range rejects {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			tok := tc.token(t)
			for name, verify := range map[string]func(string) (Principal, Claims, error){
				"Verify":        p.Verify,
				"VerifyContext": func(s string) (Principal, Claims, error) { return p.VerifyContext(context.Background(), s) },
			} {
				pr, c, err := verify(tok)
				if !errors.Is(err, tc.want) {
					t.Fatalf("%s error = %v, want %v", name, err, tc.want)
				}
				if pr.Subject != "" || c.Subject != "" || len(pr.Rooms) != 0 {
					t.Fatalf("%s returned an identity along with the error: %+v %+v", name, pr, c)
				}
				t10NoLeak(t, err, tok)
			}
		})
	}

	t.Run("leeway is 30 s on both sides", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			mod  func(jwt.MapClaims)
		}{
			{"exp 29 s ago", func(c jwt.MapClaims) { c["exp"] = clk.Now().Add(-29 * time.Second).Unix() }},
			{"nbf in 29 s", func(c jwt.MapClaims) { c["nbf"] = clk.Now().Add(29 * time.Second).Unix() }},
			{"iat in 29 s", func(c jwt.MapClaims) { c["iat"] = clk.Now().Add(29 * time.Second).Unix() }},
			{"aud as an array", func(c jwt.MapClaims) { c["aud"] = []string{"other", "aedes"} }},
		} {
			if _, _, err := p.Verify(t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, tc.mod))); err != nil {
				t.Fatalf("%s: %v", tc.name, err)
			}
		}
	})

	t.Run("clock is injected", func(t *testing.T) {
		c2 := &t10Clock{t: t10Epoch}
		v := t10New(t, c2, t10Cfg())
		tok := t10HS(t, key, jwt.SigningMethodHS256, t10Claims(c2))
		if _, _, err := v.Verify(tok); err != nil {
			t.Fatal(err)
		}
		c2.Advance(time.Hour + 31*time.Second)
		if _, _, err := v.Verify(tok); !errors.Is(err, ErrJWTExpired) {
			t.Fatalf("after the lifetime: %v", err)
		}
	})

	t.Run("a token without rooms grants no room", func(t *testing.T) {
		tok := t10HS(t, key, jwt.SigningMethodHS256, t10Claims(clk, func(c jwt.MapClaims) { delete(c, "rooms") }))
		pr, _, err := p.Verify(tok)
		if err != nil {
			t.Fatal(err)
		}
		if len(pr.Rooms) != 0 || pr.AllowsRoom("lobby") || pr.AllowsRoom("any-room") {
			t.Fatalf("principal %+v must not allow any room", pr)
		}
	})

	t.Run("error codes", func(t *testing.T) {
		if got := JWTErrorCode(ErrJWTExpired); got != protocol.CodeAuthTokenExpired {
			t.Fatalf("expired -> %s", got)
		}
		for _, e := range []error{ErrJWTSignature, ErrJWTLegacyFormat, ErrJWTAudience, errors.New("x")} {
			if got := JWTErrorCode(e); got != protocol.CodeAuthUnauthorized {
				t.Fatalf("%v -> %s", e, got)
			}
		}
	})

	t.Run("claims log value hides name and rooms", func(t *testing.T) {
		_, c, _ := p.Verify(good)
		var buf bytes.Buffer
		slog.New(slog.NewTextHandler(&buf, nil)).Info("x", "claims", c)
		if s := buf.String(); strings.Contains(s, "Alice") || strings.Contains(s, "rooms") || !strings.Contains(s, "alice") {
			t.Fatalf("log line %q", s)
		}
	})
}

func TestJWTConfig(t *testing.T) {
	kr := t10Keyring(t, t10Root)
	for _, tc := range []struct {
		name string
		kr   *Keyring
		mut  func(*config.AuthConfig)
	}{
		{"no keyring", nil, nil},
		{"empty audience", kr, func(c *config.AuthConfig) { c.JWT.Audience = "" }},
		{"jwks url with a bad scheme", kr, func(c *config.AuthConfig) { c.JWT.JWKSURL = "ftp://idp/certs"; c.JWT.Issuer = "x" }},
		{"jwks url without a host", kr, func(c *config.AuthConfig) { c.JWT.JWKSURL = "https:///certs"; c.JWT.Issuer = "x" }},
		{"jwks url without issuer", kr, func(c *config.AuthConfig) { c.JWT.JWKSURL = "https://idp/certs" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := t10Cfg()
			if tc.mut != nil {
				tc.mut(&cfg)
			}
			if _, err := NewPeerJWT(cfg, tc.kr); !errors.Is(err, ErrJWTConfig) {
				t.Fatalf("err = %v, want ErrJWTConfig", err)
			}
		})
	}
	if p, err := NewPeerJWT(config.AuthConfig{JWT: config.JWTConfig{Audience: "aedes"}}, kr); err != nil || p.ttl != time.Hour || p.maxTTL != 7*24*time.Hour {
		t.Fatalf("zero TTLs must fall back to 1 h and 7 d: %v %+v", err, p)
	}
}

// --- TestJWT: issuance ------------------------------------------------------

func TestJWTIssueRoundTrip(t *testing.T) {
	clk := &t10Clock{t: t10Epoch.Add(300 * time.Millisecond)}
	p := t10New(t, clk, t10Cfg())
	tok, exp, err := p.Issue(PeerTokenSpec{Subject: "bob", Name: "Bob B.", Presenter: true, Rooms: []string{"ops-*"}, AllowedRooms: []string{"ops-*", "dev"}, Scope: "join"})
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	if want := t10Epoch.Add(time.Hour); !exp.Equal(want) {
		t.Fatalf("exp = %v, want %v (second precision)", exp, want)
	}
	pr, c, err := p.Verify(tok)
	if err != nil {
		t.Fatalf("Verify(Issue): %v", err)
	}
	if pr.Subject != "jwt:bob" || pr.Name != "Bob B." || !pr.Presenter || pr.Source != SourcePeerJWT ||
		len(pr.Rooms) != 1 || pr.Rooms[0] != "ops-*" || !pr.AllowsRoom("ops-1") || pr.AllowsRoom("dev") {
		t.Fatalf("principal = %+v", pr)
	}
	if c.Issuer != "aedes" || len(c.Audience) != 1 || c.Audience[0] != "aedes" || c.Scope != "join" || c.ID == "" ||
		!c.ExpiresAt.Equal(exp) || !c.IssuedAt.Equal(t10Epoch) || c.Algorithm != "HS256" {
		t.Fatalf("claims = %+v", c)
	}
	// the wire form carries exactly the documented claims (plus iss, aud, typ)
	raw, err := base64.RawURLEncoding.DecodeString(strings.Split(tok, ".")[1])
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"sub", "name", "presenter", "rooms", "exp", "iat", "jti", "scope", "iss", "aud", "typ"} {
		if _, ok := m[k]; !ok {
			t.Errorf("claim %q missing from %v", k, m)
		}
	}
	if m["typ"] != PurposeJWTPeer.TokenType() {
		t.Errorf("typ = %v", m["typ"])
	}
	if strings.Contains(string(raw), t10Root) {
		t.Fatal("the root secret appears in the token")
	}
	// two tokens never share a jti
	tok2, _, _ := p.Issue(PeerTokenSpec{Subject: "bob", AllowedRooms: []string{"*"}})
	_, c2, err := p.Verify(tok2)
	if err != nil || c2.ID == c.ID || c2.Name != "bob" || c2.Scope != JWTDefaultScope {
		t.Fatalf("second token: %v %+v", err, c2)
	}
	// a token issued by one keyring does not verify under another
	other, err := NewPeerJWT(t10Cfg(), t10Keyring(t, "another-root-secret-0123456789abcdef-012345"), WithJWTClock(clk.Now))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := other.Verify(tok); !errors.Is(err, ErrJWTSignature) {
		t.Fatalf("other root: %v", err)
	}
}

func TestJWTIssueClampsTTL(t *testing.T) {
	for _, tc := range []struct {
		name   string
		cfg    func(*config.AuthConfig)
		ttl    time.Duration
		want   time.Duration
		wantOK bool
	}{
		{"zero uses the default of one hour", nil, 0, time.Hour, true},
		{"requested 30 minutes", nil, 30 * time.Minute, 30 * time.Minute, true},
		{"requested exactly the maximum", nil, 7 * 24 * time.Hour, 7 * 24 * time.Hour, true},
		{"requested 8 days is clamped to 7", nil, 8 * 24 * time.Hour, 7 * 24 * time.Hour, true},
		{"requested absurd value is clamped", nil, 100000 * time.Hour, 7 * 24 * time.Hour, true},
		{"overflowing duration is clamped", nil, time.Duration(1<<63 - 1), 7 * 24 * time.Hour, true},
		{"configured default of 2 h", func(c *config.AuthConfig) { c.JWT.TTL = config.Duration(2 * time.Hour) }, 0, 2 * time.Hour, true},
		{"default above a lower maximum is clamped", func(c *config.AuthConfig) {
			c.JWT.TTL = config.Duration(2 * time.Hour)
			c.Token.MaxTTL = config.Duration(90 * time.Minute)
		}, 0, 90 * time.Minute, true},
		{"requested above a lower maximum", func(c *config.AuthConfig) { c.Token.MaxTTL = config.Duration(10 * time.Minute) }, time.Hour, 10 * time.Minute, true},
		{"sub-second request becomes one second", nil, time.Millisecond, time.Second, true},
		{"negative is refused", nil, -time.Minute, 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			clk := &t10Clock{t: t10Epoch}
			var mut []func(*config.AuthConfig)
			if tc.cfg != nil {
				mut = append(mut, tc.cfg)
			}
			p := t10New(t, clk, t10Cfg(mut...))
			tok, exp, err := p.Issue(PeerTokenSpec{Subject: "u", AllowedRooms: []string{"*"}, TTL: tc.ttl})
			if !tc.wantOK {
				if !errors.Is(err, ErrJWTSpec) || tok != "" || !exp.IsZero() {
					t.Fatalf("Issue = (%q, %v, %v), want ErrJWTSpec", tok, exp, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("Issue: %v", err)
			}
			if got := exp.Sub(clk.Now()); got != tc.want {
				t.Fatalf("lifetime = %v, want %v", got, tc.want)
			}
			_, c, err := p.Verify(tok)
			if err != nil || !c.ExpiresAt.Equal(exp) || c.ExpiresAt.Sub(c.IssuedAt) != tc.want {
				t.Fatalf("verified lifetime %v (%v), want %v", c.ExpiresAt.Sub(c.IssuedAt), err, tc.want)
			}
		})
	}
}

func TestJWTIssueRooms(t *testing.T) {
	clk := &t10Clock{t: t10Epoch}
	p := t10New(t, clk, t10Cfg())
	for _, tc := range []struct {
		name      string
		rooms     []string
		allowed   []string
		want      []string
		wantError bool
	}{
		{"default is the issuer's allowed rooms", nil, []string{"ops-*", "dev"}, []string{"ops-*", "dev"}, false},
		{"default for an unrestricted issuer", nil, []string{"*"}, []string{"*"}, false},
		{"empty list is the default, not everything", []string{}, []string{"ops-*"}, []string{"ops-*"}, false},
		{"request inside the allowed set", []string{"ops-1"}, []string{"ops-*"}, []string{"ops-1"}, false},
		{"request of a narrower glob", []string{"ops-a*"}, []string{"ops-*"}, []string{"ops-a*"}, false},
		{"same glob", []string{"ops-*"}, []string{"ops-*"}, []string{"ops-*"}, false},
		{"unrestricted issuer may grant any", []string{"anything", "x-*"}, []string{"*"}, []string{"anything", "x-*"}, false},
		{"duplicates collapse", []string{"a", "a", "b"}, []string{"*"}, []string{"a", "b"}, false},
		{"escalation to everything", []string{"*"}, []string{"ops-*"}, nil, true},
		{"escalation to a wider glob", []string{"o*"}, []string{"ops-*"}, nil, true},
		{"escalation to another room", []string{"ops-1", "secret"}, []string{"ops-*"}, nil, true},
		{"glob that ends differently", []string{"ops-*x"}, []string{"ops-*y"}, nil, true},
		{"no allowed room, default", nil, nil, nil, true},
		{"no allowed room, request", []string{"a"}, nil, nil, true},
		{"empty pattern", []string{""}, []string{"*"}, nil, true},
		{"pattern with a slash", []string{"a/b"}, []string{"*"}, nil, true},
		{"pattern with a space", []string{"a b"}, []string{"*"}, nil, true},
		{"pattern too long", []string{strings.Repeat("a", protocol.RoomIDMaxLen+1)}, []string{"*"}, nil, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tok, _, err := p.Issue(PeerTokenSpec{Subject: "u", Rooms: tc.rooms, AllowedRooms: tc.allowed})
			if tc.wantError {
				if !errors.Is(err, ErrJWTSpec) || tok != "" {
					t.Fatalf("Issue = (%q, %v), want ErrJWTSpec", tok, err)
				}
				for _, r := range tc.rooms {
					if r != "" && len(r) < 40 && strings.Contains(err.Error(), r) && r != "a" {
						t.Fatalf("error %q echoes the pattern %q", err, r)
					}
				}
				return
			}
			if err != nil {
				t.Fatalf("Issue: %v", err)
			}
			pr, _, err := p.Verify(tok)
			if err != nil {
				t.Fatal(err)
			}
			if fmt.Sprint(pr.Rooms) != fmt.Sprint(tc.want) {
				t.Fatalf("rooms = %v, want %v", pr.Rooms, tc.want)
			}
		})
	}

	t.Run("the caller's slices are not kept", func(t *testing.T) {
		allowed := []string{"ops-*"}
		tok, _, err := p.Issue(PeerTokenSpec{Subject: "u", AllowedRooms: allowed})
		if err != nil {
			t.Fatal(err)
		}
		allowed[0] = "changed"
		if pr, _, _ := p.Verify(tok); len(pr.Rooms) != 1 || pr.Rooms[0] != "ops-*" {
			t.Fatalf("rooms = %v", pr.Rooms)
		}
	})
	t.Run("too many rooms", func(t *testing.T) {
		many := make([]string, jwtMaxRooms+1)
		for i := range many {
			many[i] = fmt.Sprintf("r-%d", i)
		}
		if _, _, err := p.Issue(PeerTokenSpec{Subject: "u", Rooms: many, AllowedRooms: []string{"*"}}); !errors.Is(err, ErrJWTSpec) {
			t.Fatalf("err = %v", err)
		}
	})
}

func TestJWTIssueSpec(t *testing.T) {
	clk := &t10Clock{t: t10Epoch}
	p := t10New(t, clk, t10Cfg())
	ok := PeerTokenSpec{Subject: "u", AllowedRooms: []string{"*"}}
	for _, tc := range []struct {
		name string
		mod  func(*PeerTokenSpec)
	}{
		{"empty subject", func(s *PeerTokenSpec) { s.Subject = "" }},
		{"subject with a control character", func(s *PeerTokenSpec) { s.Subject = "a\nb" }},
		{"subject too long", func(s *PeerTokenSpec) { s.Subject = strings.Repeat("s", jwtSubjectMax+1) }},
		{"subject not UTF-8", func(s *PeerTokenSpec) { s.Subject = "a\xffb" }},
		{"name too long", func(s *PeerTokenSpec) { s.Name = strings.Repeat("n", protocol.DisplayNameMaxLen+1) }},
		{"scope with a control character", func(s *PeerTokenSpec) { s.Scope = "a\x01" }},
		{"scope too long", func(s *PeerTokenSpec) { s.Scope = strings.Repeat("s", jwtScopeMax+1) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := ok
			tc.mod(&s)
			if tok, _, err := p.Issue(s); !errors.Is(err, ErrJWTSpec) || tok != "" {
				t.Fatalf("Issue = (%q, %v)", tok, err)
			}
		})
	}
	// a token that would exceed 4 KiB is not minted (it would be refused at the door)
	big := ok
	big.Scope = strings.Repeat("s", jwtScopeMax)
	big.Name = strings.Repeat("n", protocol.DisplayNameMaxLen)
	big.Subject = strings.Repeat("s", jwtSubjectMax)
	rooms := make([]string, jwtMaxRooms)
	for i := range rooms {
		rooms[i] = strings.Repeat("r", protocol.RoomIDMaxLen-4) + fmt.Sprintf("%04d", i)
	}
	big.AllowedRooms = rooms
	if tok, _, err := p.Issue(big); !errors.Is(err, ErrJWTSpec) || tok != "" {
		t.Fatalf("oversized claims: (%d bytes, %v)", len(tok), err)
	}
}

// --- TestJWT: shared HS256 primitives ---------------------------------------

type t10SvcClaims struct {
	TokenClaims
	Room string `json:"room"`
}

func TestJWTPrimitives(t *testing.T) {
	clk := &t10Clock{t: t10Epoch}
	kr := t10Keyring(t, t10Root)
	params := hsVerifyParams{Audience: "aedes", Issuer: JWTSelfIssuer, Now: clk.Now}
	mint := func(t *testing.T, purpose Purpose, mod func(*t10SvcClaims)) string {
		t.Helper()
		c := &t10SvcClaims{Room: "ops-1"}
		c.Issuer, c.Audience = JWTSelfIssuer, jwt.ClaimStrings{"aedes"}
		c.ExpiresAt = jwt.NewNumericDate(clk.Now().Add(2 * time.Minute))
		c.Subject = "svc"
		if mod != nil {
			mod(c)
		}
		tok, err := signHS256(kr, purpose, c)
		if err != nil {
			t.Fatalf("signHS256: %v", err)
		}
		return tok
	}

	t.Run("round trip sets and checks typ", func(t *testing.T) {
		tok := mint(t, PurposeSvcCreateRoom, nil)
		var got t10SvcClaims
		if err := verifyHS256(kr, PurposeSvcCreateRoom, tok, &got, params); err != nil {
			t.Fatalf("verifyHS256: %v", err)
		}
		if got.Room != "ops-1" || got.Type != "svc-create-room" || got.Subject != "svc" {
			t.Fatalf("claims = %+v", got)
		}
	})
	t.Run("a purpose never verifies for another", func(t *testing.T) {
		tok := mint(t, PurposeSvcCreateRoom, nil)
		for _, other := range Purposes() {
			if other == PurposeSvcCreateRoom {
				continue
			}
			var got t10SvcClaims
			if err := verifyHS256(kr, other, tok, &got, params); !errors.Is(err, ErrJWTSignature) {
				t.Fatalf("verify as %s: %v", other, err)
			}
		}
	})
	t.Run("typ of another purpose under the right key", func(t *testing.T) {
		// signed with the svc-identity key but claiming svc-create-room
		c := &t10SvcClaims{Room: "r", TokenClaims: TokenClaims{Type: "svc-create-room", RegisteredClaims: jwt.RegisteredClaims{
			Issuer: "aedes", Audience: jwt.ClaimStrings{"aedes"}, ExpiresAt: jwt.NewNumericDate(clk.Now().Add(time.Minute)),
		}}}
		raw, err := jwt.NewWithClaims(jwt.SigningMethodHS256, c).SignedString(kr.Key(PurposeSvcIdentity))
		if err != nil {
			t.Fatal(err)
		}
		var got t10SvcClaims
		if err := verifyHS256(kr, PurposeSvcIdentity, raw, &got, params); !errors.Is(err, ErrJWTType) {
			t.Fatalf("err = %v, want ErrJWTType", err)
		}
		c.Type = "garbage"
		raw, _ = jwt.NewWithClaims(jwt.SigningMethodHS256, c).SignedString(kr.Key(PurposeSvcIdentity))
		if err := verifyHS256(kr, PurposeSvcIdentity, raw, &got, params); !errors.Is(err, ErrJWTType) {
			t.Fatalf("unknown typ: %v", err)
		}
	})
	t.Run("an unknown purpose is an error, never a panic", func(t *testing.T) {
		c := &t10SvcClaims{}
		if _, err := signHS256(kr, Purpose("bogus"), c); !errors.Is(err, ErrJWTConfig) {
			t.Fatalf("sign: %v", err)
		}
		if err := verifyHS256(kr, Purpose("bogus"), "a.b.c", c, params); !errors.Is(err, ErrJWTConfig) {
			t.Fatalf("verify: %v", err)
		}
		if _, err := signHS256(nil, PurposeSvcCreateRoom, c); !errors.Is(err, ErrJWTConfig) {
			t.Fatalf("nil keyring: %v", err)
		}
	})
	t.Run("audience, issuer, expiry and size are checked here too", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			tok  string
			want error
		}{
			{"audience", mint(t, PurposeAPI, func(c *t10SvcClaims) { c.Audience = jwt.ClaimStrings{"x"} }), ErrJWTAudience},
			{"issuer", mint(t, PurposeAPI, func(c *t10SvcClaims) { c.Issuer = "x" }), ErrJWTIssuer},
			{"no exp", mint(t, PurposeAPI, func(c *t10SvcClaims) { c.ExpiresAt = nil }), ErrJWTClaims},
			{"expired", mint(t, PurposeAPI, func(c *t10SvcClaims) { c.ExpiresAt = jwt.NewNumericDate(clk.Now().Add(-time.Minute)) }), ErrJWTExpired},
			{"size", strings.Repeat("a", JWTMaxTokenBytes+1), ErrJWTTooLarge},
			{"legacy", "U2FsdGVkX1abc", ErrJWTLegacyFormat},
		} {
			var got t10SvcClaims // fresh: the decoder leaves absent claims untouched
			if err := verifyHS256(kr, PurposeAPI, tc.tok, &got, params); !errors.Is(err, tc.want) {
				t.Errorf("%s: err = %v, want %v", tc.name, err, tc.want)
			}
		}
		for _, bad := range []hsVerifyParams{{Issuer: "aedes"}, {Audience: "aedes"}} {
			var got t10SvcClaims
			if err := verifyHS256(kr, PurposeAPI, mint(t, PurposeAPI, nil), &got, bad); !errors.Is(err, ErrJWTConfig) {
				t.Errorf("params %+v: %v", bad, err)
			}
		}
	})
	t.Run("an oversized claim set is not minted", func(t *testing.T) {
		c := &t10SvcClaims{Room: strings.Repeat("r", JWTMaxTokenBytes)}
		if tok, err := signHS256(kr, PurposeAPI, c); !errors.Is(err, ErrJWTSpec) || tok != "" {
			t.Fatalf("(%d, %v)", len(tok), err)
		}
	})
}

// --- TestJWT: RS256 and the JWKS --------------------------------------------

func TestJWTRS256(t *testing.T) {
	k1, k2, k3 := t10RSA(t, 0), t10RSA(t, 1), t10RSA(t, 2)
	pub := func(ks ...*rsa.PrivateKey) map[string]*rsa.PublicKey {
		m := map[string]*rsa.PublicKey{}
		for _, k := range ks {
			switch k {
			case k1:
				m["k1"] = &k.PublicKey
			case k2:
				m["k2"] = &k.PublicKey
			case k3:
				m["k3"] = &k.PublicKey
			}
		}
		return m
	}
	ctx := context.Background()

	t.Run("external token is verified without the Aedes typ", func(t *testing.T) {
		clk := &t10Clock{t: t10Epoch}
		srv := t10NewServer(t, pub(k1))
		p := t10RSVerifier(t, clk, srv)
		tok := t10RS(t, k1, "k1", t10RSClaims(clk, func(c jwt.MapClaims) { c["sub"] = "kc-user-1" }))
		pr, c, err := p.VerifyContext(ctx, tok)
		if err != nil {
			t.Fatalf("VerifyContext: %v", err)
		}
		if pr.Subject != "jwt:kc-user-1" || pr.Source != SourcePeerJWT || c.Algorithm != "RS256" || c.Issuer != t10IdP || !pr.AllowsRoom("any") {
			t.Fatalf("%+v %+v", pr, c)
		}
		if srv.hits.Load() != 1 {
			t.Fatalf("hits = %d", srv.hits.Load())
		}
		// the key is now cached: the pure Verify works and does no I/O
		if _, _, err := p.Verify(tok); err != nil {
			t.Fatalf("Verify after load: %v", err)
		}
		if _, _, err := p.VerifyContext(ctx, tok); err != nil || srv.hits.Load() != 1 {
			t.Fatalf("cached verify: %v hits=%d", err, srv.hits.Load())
		}
		// an HS256 token of Aedes still verifies on the same verifier
		hs := t10HS(t, t10PeerKey(t), jwt.SigningMethodHS256, t10Claims(clk))
		if _, c, err := p.Verify(hs); err != nil || c.Algorithm != "HS256" {
			t.Fatalf("HS256 next to RS256: %v", err)
		}
	})

	t.Run("pure Verify never touches the network", func(t *testing.T) {
		clk := &t10Clock{t: t10Epoch}
		srv := t10NewServer(t, pub(k1))
		p := t10RSVerifier(t, clk, srv)
		tok := t10RS(t, k1, "k1", t10RSClaims(clk))
		if _, _, err := p.Verify(tok); !errors.Is(err, ErrJWTUnknownKey) {
			t.Fatalf("err = %v", err)
		}
		if srv.hits.Load() != 0 {
			t.Fatalf("Verify made %d requests", srv.hits.Load())
		}
	})

	t.Run("rejections", func(t *testing.T) {
		clk := &t10Clock{t: t10Epoch}
		srv := t10NewServer(t, pub(k1))
		p := t10RSVerifier(t, clk, srv)
		if err := p.RefreshJWKS(ctx); err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			name string
			tok  string
			want error
		}{
			{"wrong issuer", t10RS(t, k1, "k1", t10RSClaims(clk, func(c jwt.MapClaims) { c["iss"] = "https://evil.example" })), ErrJWTIssuer},
			{"missing issuer", t10RS(t, k1, "k1", t10RSClaims(clk, func(c jwt.MapClaims) { delete(c, "iss") })), ErrJWTClaims},
			{"aedes as issuer", t10RS(t, k1, "k1", t10RSClaims(clk, func(c jwt.MapClaims) { c["iss"] = "aedes" })), ErrJWTIssuer},
			{"wrong audience", t10RS(t, k1, "k1", t10RSClaims(clk, func(c jwt.MapClaims) { c["aud"] = "other" })), ErrJWTAudience},
			{"missing audience", t10RS(t, k1, "k1", t10RSClaims(clk, func(c jwt.MapClaims) { delete(c, "aud") })), ErrJWTClaims},
			{"expired", t10RS(t, k1, "k1", t10RSClaims(clk, func(c jwt.MapClaims) { c["exp"] = clk.Now().Add(-time.Minute).Unix() })), ErrJWTExpired},
			{"no exp", t10RS(t, k1, "k1", t10RSClaims(clk, func(c jwt.MapClaims) { delete(c, "exp") })), ErrJWTClaims},
			{"not yet valid", t10RS(t, k1, "k1", t10RSClaims(clk, func(c jwt.MapClaims) { c["nbf"] = clk.Now().Add(time.Minute).Unix() })), ErrJWTNotYetValid},
			{"signed by an unpublished key under a published kid", t10RS(t, k2, "k1", t10RSClaims(clk)), ErrJWTSignature},
			{"no kid", t10RS(t, k1, "", t10RSClaims(clk)), ErrJWTMalformed},
			{"HS256 keyed with the public key bytes", t10HS(t, k1.N.Bytes(), jwt.SigningMethodHS256, t10RSClaims(clk)), ErrJWTSignature},
			{"external HS256 token claiming the idp issuer, signed with a guessed key", t10HS(t, []byte("guess"), jwt.SigningMethodHS256, t10RSClaims(clk)), ErrJWTSignature},
		} {
			_, _, err := p.VerifyContext(ctx, tc.tok)
			if !errors.Is(err, tc.want) {
				t.Errorf("%s: err = %v, want %v", tc.name, err, tc.want)
			}
			t10NoLeak(t, err, tc.tok)
		}
		// RS256 header, HMAC signature computed with the Aedes key or the public key
		for name, mk := range map[string][]byte{"aedes key": t10PeerKey(t), "public modulus": k1.N.Bytes()} {
			h := t10Seg(t, map[string]string{"alg": "RS256", "kid": "k1"})
			pl := t10Seg(t, t10RSClaims(clk))
			mac := hmac.New(sha256.New, mk)
			mac.Write([]byte(h + "." + pl))
			tok := h + "." + pl + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
			if _, _, err := p.VerifyContext(ctx, tok); !errors.Is(err, ErrJWTSignature) {
				t.Errorf("RS256 header + HMAC (%s): %v", name, err)
			}
		}
		// alg=none and an unsupported algorithm are refused whatever the JWKS holds
		none := t10Seg(t, map[string]string{"alg": "none", "kid": "k1"}) + "." + t10Seg(t, t10RSClaims(clk)) + "."
		if _, _, err := p.VerifyContext(ctx, none); !errors.Is(err, ErrJWTAlgorithm) {
			t.Errorf("none: %v", err)
		}
		ps := t10Seg(t, map[string]string{"alg": "PS256", "kid": "k1"}) + "." + t10Seg(t, t10RSClaims(clk)) + ".AAAA"
		if _, _, err := p.VerifyContext(ctx, ps); !errors.Is(err, ErrJWTAlgorithm) {
			t.Errorf("PS256: %v", err)
		}
	})

	t.Run("unknown kid refreshes once per interval", func(t *testing.T) {
		clk := &t10Clock{t: t10Epoch}
		srv := t10NewServer(t, pub(k1))
		p := t10RSVerifier(t, clk, srv)
		if _, _, err := p.VerifyContext(ctx, t10RS(t, k1, "k1", t10RSClaims(clk))); err != nil {
			t.Fatal(err)
		}
		if srv.hits.Load() != 1 {
			t.Fatalf("hits = %d", srv.hits.Load())
		}
		// a hostile client sending many tokens with made-up kids: no request at all
		// inside the interval (the load above counts as the last attempt)
		for i := 0; i < 200; i++ {
			tok := t10RS(t, k2, fmt.Sprintf("evil-%d", i), t10RSClaims(clk))
			if _, _, err := p.VerifyContext(ctx, tok); !errors.Is(err, ErrJWTUnknownKey) {
				t.Fatalf("token %d: %v", i, err)
			}
		}
		if srv.hits.Load() != 1 {
			t.Fatalf("hostile kids caused %d requests", srv.hits.Load())
		}
		// the key rotates: k2 is published; before the interval elapses it is not seen
		srv.set(t10JWKSBody(pub(k1, k2)), http.StatusOK, 0)
		tok2 := t10RS(t, k2, "k2", t10RSClaims(clk))
		if _, _, err := p.VerifyContext(ctx, tok2); !errors.Is(err, ErrJWTUnknownKey) {
			t.Fatalf("inside the interval: %v", err)
		}
		clk.Advance(31 * time.Second)
		if _, _, err := p.VerifyContext(ctx, tok2); err != nil {
			t.Fatalf("after the interval: %v", err)
		}
		if srv.hits.Load() != 2 {
			t.Fatalf("hits = %d", srv.hits.Load())
		}
		// many different unknown kids after the interval: exactly one more attempt
		clk.Advance(31 * time.Second)
		for i := 0; i < 50; i++ {
			_, _, _ = p.VerifyContext(ctx, t10RS(t, k3, fmt.Sprintf("evil-%d", i), t10RSClaims(clk)))
		}
		if srv.hits.Load() != 3 {
			t.Fatalf("hits = %d, want 3", srv.hits.Load())
		}
	})

	t.Run("concurrent unknown kids cost one request", func(t *testing.T) {
		clk := &t10Clock{t: t10Epoch}
		srv := t10NewServer(t, pub(k1))
		srv.set(t10JWKSBody(pub(k1)), http.StatusOK, 100*time.Millisecond)
		p := t10RSVerifier(t, clk, srv)
		tok := t10RS(t, k1, "k1", t10RSClaims(clk))
		var wg sync.WaitGroup
		errs := make(chan error, 32)
		for i := 0; i < 32; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				_, _, err := p.VerifyContext(ctx, tok)
				errs <- err
			}()
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			if err != nil {
				t.Fatalf("a concurrent verification failed: %v", err)
			}
		}
		if srv.hits.Load() != 1 {
			t.Fatalf("hits = %d, want 1", srv.hits.Load())
		}
	})

	t.Run("a failed fetch keeps the last good set", func(t *testing.T) {
		clk := &t10Clock{t: t10Epoch}
		srv := t10NewServer(t, pub(k1))
		var logs bytes.Buffer
		p := t10RSVerifier(t, clk, srv, WithJWTLogger(slog.New(slog.NewTextHandler(&logs, nil))))
		tok := t10RS(t, k1, "k1", t10RSClaims(clk, func(c jwt.MapClaims) { c["exp"] = clk.Now().Add(48 * time.Hour).Unix() }))
		if _, _, err := p.VerifyContext(ctx, tok); err != nil {
			t.Fatal(err)
		}
		for name, step := range map[string]func(){
			"status 500":       func() { srv.set([]byte("oops"), http.StatusInternalServerError, 0) },
			"invalid JSON":     func() { srv.set([]byte("{not json"), http.StatusOK, 0) },
			"empty key set":    func() { srv.set([]byte(`{"keys":[]}`), http.StatusOK, 0) },
			"no usable key":    func() { srv.set([]byte(`{"keys":[{"kty":"oct","kid":"k1","k":"AAAA"}]}`), http.StatusOK, 0) },
			"oversized answer": func() { srv.set(bytes.Repeat([]byte(" "), jwksMaxBytes+10), http.StatusOK, 0) },
			"redirect":         func() { srv.set(nil, http.StatusFound, 0) },
		} {
			step()
			before := srv.hits.Load()
			clk.Advance(2 * time.Hour) // older than maxAge: a refresh is attempted for a known kid
			tok := t10RS(t, k1, "k1", t10RSClaims(clk))
			if _, _, err := p.VerifyContext(ctx, tok); err != nil {
				t.Fatalf("%s: verification with the cached key failed: %v", name, err)
			}
			for i := 0; i < 2000 && srv.hits.Load() == before; i++ { // the refresh is in the background
				time.Sleep(time.Millisecond)
			}
			if srv.hits.Load() != before+1 {
				t.Fatalf("%s: hits %d -> %d, the refresh was not attempted once", name, before, srv.hits.Load())
			}
			if err := p.RefreshJWKS(ctx); !errors.Is(err, ErrJWKSFetch) {
				t.Fatalf("%s: RefreshJWKS = %v", name, err)
			}
		}
		// the endpoint recovers and a later refresh replaces the set
		srv.set(t10JWKSBody(pub(k2)), http.StatusOK, 0)
		if err := p.RefreshJWKS(ctx); err != nil {
			t.Fatal(err)
		}
		if _, _, err := p.Verify(t10RS(t, k1, "k1", t10RSClaims(clk))); !errors.Is(err, ErrJWTUnknownKey) {
			t.Fatalf("a removed key must stop verifying after a good refresh: %v", err)
		}
		if _, _, err := p.Verify(t10RS(t, k2, "k2", t10RSClaims(clk))); err != nil {
			t.Fatalf("new key: %v", err)
		}
		if !strings.Contains(logs.String(), "jwks refresh failed") {
			t.Fatalf("failures must be logged: %q", logs.String())
		}
	})

	t.Run("an endpoint that is down is not hammered", func(t *testing.T) {
		clk := &t10Clock{t: t10Epoch}
		srv := t10NewServer(t, pub(k1))
		srv.set(nil, http.StatusServiceUnavailable, 0)
		p := t10RSVerifier(t, clk, srv)
		tok := t10RS(t, k1, "k1", t10RSClaims(clk))
		for i := 0; i < 100; i++ {
			if _, _, err := p.VerifyContext(ctx, tok); !errors.Is(err, ErrJWTUnknownKey) {
				t.Fatalf("err = %v", err)
			}
		}
		if srv.hits.Load() != 1 {
			t.Fatalf("hits = %d, want 1", srv.hits.Load())
		}
	})

	t.Run("the context bounds the fetch", func(t *testing.T) {
		clk := &t10Clock{t: t10Epoch}
		srv := t10NewServer(t, pub(k1))
		srv.set(t10JWKSBody(pub(k1)), http.StatusOK, 5*time.Second)
		p := t10RSVerifier(t, clk, srv)
		cctx, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
		defer cancel()
		start := time.Now()
		_, _, err := p.VerifyContext(cctx, t10RS(t, k1, "k1", t10RSClaims(clk)))
		if !errors.Is(err, ErrJWTUnknownKey) || time.Since(start) > 3*time.Second {
			t.Fatalf("err = %v after %v", err, time.Since(start))
		}
		if err := p.RefreshJWKS(cctx); !errors.Is(err, ErrJWKSFetch) {
			t.Fatalf("RefreshJWKS with an expired context = %v", err)
		}
	})

	t.Run("a known kid does not wait for a refresh in progress", func(t *testing.T) {
		clk := &t10Clock{t: t10Epoch}
		srv := t10NewServer(t, pub(k1))
		p := t10RSVerifier(t, clk, srv)
		if err := p.RefreshJWKS(ctx); err != nil {
			t.Fatal(err)
		}
		srv.set(t10JWKSBody(pub(k1)), http.StatusOK, 600*time.Millisecond)
		clk.Advance(2 * time.Hour) // set is stale
		tok := t10RS(t, k1, "k1", t10RSClaims(clk))
		var wg sync.WaitGroup
		var slowest atomic.Int64
		for i := 0; i < 20; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				start := time.Now()
				if _, _, err := p.VerifyContext(ctx, tok); err != nil {
					t.Errorf("verify: %v", err)
				}
				if d := int64(time.Since(start)); d > slowest.Load() {
					slowest.Store(d)
				}
			}()
		}
		wg.Wait()
		if d := time.Duration(slowest.Load()); d > 300*time.Millisecond {
			t.Fatalf("a verification with a cached kid waited %v", d)
		}
		for i := 0; i < 2000 && srv.hits.Load() < 2; i++ {
			time.Sleep(time.Millisecond)
		}
		if srv.hits.Load() != 2 {
			t.Fatalf("hits = %d, want exactly one background refresh", srv.hits.Load())
		}
		time.Sleep(700 * time.Millisecond) // let the background fetch end before the server closes
	})

	t.Run("failed refresh: known kid stays immediate, one attempt per interval", func(t *testing.T) {
		clk := &t10Clock{t: t10Epoch}
		srv := t10NewServer(t, pub(k1))
		p := t10RSVerifier(t, clk, srv)
		if err := p.RefreshJWKS(ctx); err != nil {
			t.Fatal(err)
		}
		srv.set(nil, http.StatusServiceUnavailable, 400*time.Millisecond)
		clk.Advance(2 * time.Hour)
		tok := t10RS(t, k1, "k1", t10RSClaims(clk))
		for round := int32(0); round < 3; round++ {
			for i := 0; i < 50; i++ {
				start := time.Now()
				if _, _, err := p.VerifyContext(ctx, tok); err != nil || time.Since(start) > 200*time.Millisecond {
					t.Fatalf("round %d: %v after %v", round, err, time.Since(start))
				}
			}
			time.Sleep(500 * time.Millisecond) // the failing fetch ends
			if got, want := srv.hits.Load(), 2+round; got != want {
				t.Fatalf("round %d: hits = %d, want %d", round, got, want)
			}
			clk.Advance(31 * time.Second) // next interval
		}
	})

	t.Run("a refresh waiting behind another honours its context", func(t *testing.T) {
		clk := &t10Clock{t: t10Epoch}
		srv := t10NewServer(t, pub(k1))
		srv.set(t10JWKSBody(pub(k1)), http.StatusOK, 300*time.Millisecond)
		p := t10RSVerifier(t, clk, srv)
		done := make(chan error, 1)
		go func() { done <- p.RefreshJWKS(ctx) }()
		for srv.hits.Load() == 0 {
			time.Sleep(time.Millisecond)
		}
		cctx, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
		defer cancel()
		if err := p.RefreshJWKS(cctx); !errors.Is(err, ErrJWKSFetch) {
			t.Fatalf("waiter: %v", err)
		}
		if err := <-done; err != nil {
			t.Fatalf("first fetch: %v", err)
		}
	})

	t.Run("errors and logs carry neither the URL nor the token", func(t *testing.T) {
		clk := &t10Clock{t: t10Epoch}
		srv := t10NewServer(t, pub(k1))
		srv.set(nil, http.StatusForbidden, 0)
		var logs bytes.Buffer
		p := t10New(t, clk, t10Cfg(func(c *config.AuthConfig) {
			c.JWT.JWKSURL = srv.URL + "/certs?apikey=URLSECRET"
			c.JWT.Issuer = t10IdP
		}), WithJWTLogger(slog.New(slog.NewTextHandler(&logs, nil))))
		tok := t10RS(t, k1, "k1", t10RSClaims(clk))
		_, _, verr := p.VerifyContext(ctx, tok)
		rerr := p.RefreshJWKS(ctx)
		srv.Close() // connection refused now
		clk.Advance(time.Minute)
		_, _, verr2 := p.VerifyContext(ctx, tok)
		rerr2 := p.RefreshJWKS(ctx)
		for _, e := range []error{verr, rerr, verr2, rerr2} {
			if e == nil || strings.Contains(e.Error(), "URLSECRET") || strings.Contains(e.Error(), "apikey") {
				t.Fatalf("error %v", e)
			}
			t10NoLeak(t, e, tok)
		}
		if s := logs.String(); strings.Contains(s, "URLSECRET") || strings.Contains(s, "apikey") || strings.Contains(s, strings.Split(tok, ".")[1]) {
			t.Fatalf("log leaks: %q", s)
		}
	})

	t.Run("no JWKS configured: RefreshJWKS is a no-op", func(t *testing.T) {
		p := t10New(t, &t10Clock{t: t10Epoch}, t10Cfg())
		if err := p.RefreshJWKS(ctx); err != nil {
			t.Fatal(err)
		}
	})
}

func TestJWTIssueDerivedName(t *testing.T) {
	clk := &t10Clock{t: t10Epoch}
	p := t10New(t, clk, t10Cfg())
	email := strings.Repeat("a", 244) + "@ex.org" // 251 chars
	email += "m"                                  // 252
	for _, tc := range []struct{ name, sub string }{
		{"65 characters", strings.Repeat("u", 65)},
		{"email of 252", email},
		{"combining marks at the cut", strings.Repeat("u", 63) + "e\u0301\u0301" + "zz"},
	} {
		tok, _, err := p.Issue(PeerTokenSpec{Subject: tc.sub, AllowedRooms: []string{"*"}})
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		pr, c, err := p.Verify(tok)
		if err != nil || c.Subject != tc.sub || pr.Subject != "jwt:"+tc.sub {
			t.Fatalf("%s: %v %+v", tc.name, err, c)
		}
		if n := len([]rune(pr.Name)); n == 0 || n > protocol.DisplayNameMaxLen || !strings.HasPrefix(tc.sub, strings.TrimRight(pr.Name, "")) {
			t.Fatalf("%s: name has %d code points", tc.name, n)
		}
	}
	if _, _, err := p.Issue(PeerTokenSpec{Subject: "u", Name: strings.Repeat("n", 65), AllowedRooms: []string{"*"}}); !errors.Is(err, ErrJWTSpec) {
		t.Fatalf("explicit long name: %v", err)
	}
}

func TestJWTJWKSParse(t *testing.T) {
	body, err := os.ReadFile("testdata/jwks.json")
	if err != nil {
		t.Fatal(err)
	}
	// the fixture holds public keys only
	var doc struct {
		Keys []map[string]any `json:"keys"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		t.Fatal(err)
	}
	for i, k := range doc.Keys {
		for _, priv := range []string{"d", "p", "q", "dp", "dq", "qi", "k", "oth"} {
			if _, ok := k[priv]; ok {
				t.Fatalf("testdata/jwks.json key %d carries the private member %q", i, priv)
			}
		}
	}
	keys, err := parseJWKS(body)
	if err != nil {
		t.Fatalf("parseJWKS: %v", err)
	}
	// kept: the two 2048-bit RSA signature keys; skipped: EC, use=enc, 1024-bit, no kid, alg RS512, duplicate kid
	if len(keys) != 2 || keys["rsa-2048-a"] == nil || keys["rsa-2048-b"] == nil {
		t.Fatalf("kids = %v", t10Kids(keys))
	}
	// of a duplicated kid the first wins
	first, _ := base64.RawURLEncoding.DecodeString(doc.Keys[0]["n"].(string))
	if keys["rsa-2048-a"].N.Cmp(new(big.Int).SetBytes(first)) != 0 {
		t.Fatal("the first key of a duplicated kid must win")
	}
	for _, bad := range []string{``, `[]`, `{"keys":"x"}`, `{"keys":[]}`, `{"keys":[{"kty":"RSA","kid":"a","n":"AQAB","e":"AQAB"}]}`,
		`{"keys":[{"kty":"RSA","kid":"a","n":"` + strings.Repeat("_", 400) + `","e":"AA"}]}`} {
		if _, err := parseJWKS([]byte(bad)); err == nil {
			t.Errorf("parseJWKS(%.40q) accepted", bad)
		}
	}
	// the fixture feeds a verifier: tokens signed with an unrelated key do not verify
	clk := &t10Clock{t: t10Epoch}
	srv := t10NewServer(t, nil)
	srv.set(body, http.StatusOK, 0)
	p := t10RSVerifier(t, clk, srv)
	if err := p.RefreshJWKS(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, _, err := p.Verify(t10RS(t, t10RSA(t, 0), "rsa-2048-a", t10RSClaims(clk))); !errors.Is(err, ErrJWTSignature) {
		t.Fatalf("err = %v", err)
	}
}

func t10Kids(m map[string]*rsa.PublicKey) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	return out
}

// --- fuzz -------------------------------------------------------------------

func FuzzJWTVerify(f *testing.F) {
	clk := &t10Clock{t: t10Epoch}
	kr := t10Keyring(f, t10Root)
	p, err := NewPeerJWT(t10Cfg(), kr, WithJWTClock(clk.Now))
	if err != nil {
		f.Fatal(err)
	}
	good, _, err := p.Issue(PeerTokenSpec{Subject: "fz", AllowedRooms: []string{"*"}})
	if err != nil {
		f.Fatal(err)
	}
	for _, s := range []string{good, "", "a.b.c", "U2FsdGVkX1abc", good[:len(good)-3], strings.Repeat("A", 5000),
		t10Seg(f, map[string]string{"alg": "none"}) + "." + t10Seg(f, map[string]string{"sub": "x"}) + "."} {
		f.Add(s)
	}
	known := []error{ErrJWTTooLarge, ErrJWTLegacyFormat, ErrJWTMalformed, ErrJWTAlgorithm, ErrJWTSignature, ErrJWTExpired,
		ErrJWTNotYetValid, ErrJWTIssuer, ErrJWTAudience, ErrJWTType, ErrJWTClaims, ErrJWTUnknownKey}
	f.Fuzz(func(t *testing.T, tok string) {
		pr, c, err := p.Verify(tok)
		if err == nil {
			if tok != good && pr.Subject == "" {
				t.Fatalf("accepted a token without identity")
			}
			return
		}
		if pr.Subject != "" || c.Subject != "" {
			t.Fatal("identity returned with an error")
		}
		for _, k := range known {
			if errors.Is(err, k) {
				return
			}
		}
		t.Fatalf("unexpected error %v", err)
	})
}
