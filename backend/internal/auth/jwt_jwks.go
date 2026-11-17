package auth

// jwt_jwks.go is the I/O side of RS256 verification: a cache of the RSA public
// keys published at auth.jwt.jwks_url. Everything here that touches the network
// is reached only through jwksCache.refresh, which PeerJWT.VerifyContext and
// PeerJWT.RefreshJWKS call from request goroutines; lookup, which the pure
// PeerJWT.Verify uses, only reads the in-memory set. The cache starts no
// goroutine: a fetch runs on the goroutine of the caller, bounded by its context
// and by the HTTP client timeout.

import (
	"context"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	defaultJWKSMinInterval = 30 * time.Second
	defaultJWKSMaxAge      = time.Hour
	jwksTimeout            = 10 * time.Second
	// jwksMaxBytes bounds the response body.
	jwksMaxBytes = 1 << 20
	// jwksMaxEntries bounds the keys looked at in one set.
	jwksMaxEntries = 64
	jwksMinRSABits = 2048
	jwksMaxRSABits = 8192
)

// Errors of the JWKS fetch. They carry a fixed reason, never the URL or the body.
var (
	// ErrJWKSFetch: the key set could not be fetched or parsed; the previous set stays in use.
	ErrJWKSFetch = errors.New("auth: jwks: fetch failed")
	// ErrJWKSThrottled: a refresh was attempted less than the refresh interval ago.
	ErrJWKSThrottled = errors.New("auth: jwks: refresh throttled")
)

// newJWKSClient is the default client: a timeout and no redirects (the URL is
// operator configuration; a redirect would send the fetch somewhere nobody chose).
func newJWKSClient() *http.Client {
	return &http.Client{
		Timeout:       jwksTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

type jwksCache struct {
	url         string
	host        string // for logs: the URL itself may carry a secret in its path or query
	client      *http.Client
	now         func() time.Time
	minInterval time.Duration
	maxAge      time.Duration
	log         *slog.Logger

	fetchSem chan struct{} // one slot: serialises fetches, waiters honour their context

	mu          sync.RWMutex
	keys        map[string]*rsa.PublicKey
	fetchedAt   time.Time // last successful fetch
	lastAttempt time.Time // last fetch attempt, successful or not
}

func newJWKSCache(rawURL string, client *http.Client, now func() time.Time, minInterval, maxAge time.Duration, log *slog.Logger) *jwksCache {
	host := ""
	if u, err := url.Parse(rawURL); err == nil {
		host = u.Host
	}
	return &jwksCache{
		url: rawURL, host: host, client: client, now: now, minInterval: minInterval, maxAge: maxAge, log: log,
		fetchSem: make(chan struct{}, 1), keys: map[string]*rsa.PublicKey{},
	}
}

// lookup returns the cached key for kid. It never blocks on I/O.
func (c *jwksCache) lookup(kid string) (*rsa.PublicKey, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	k, ok := c.keys[kid]
	return k, ok
}

// stale reports whether the set was never loaded or is older than maxAge.
func (c *jwksCache) stale() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.fetchedAt.IsZero() || c.now().Sub(c.fetchedAt) >= c.maxAge
}

// refresh fetches the set. Fetches are serialised; unless force is set, an
// attempt less than minInterval after the previous one (successful or not) does
// not touch the network and returns ErrJWKSThrottled, so neither a hostile kid
// nor a dead endpoint turns into one request per token. A failure leaves the
// current set untouched.
func (c *jwksCache) refresh(ctx context.Context, force bool) error {
	select {
	case c.fetchSem <- struct{}{}:
	case <-ctx.Done():
		return fmt.Errorf("%w: %w", ErrJWKSFetch, ctx.Err())
	}
	defer func() { <-c.fetchSem }()

	now := c.now()
	c.mu.Lock()
	if !force && !c.lastAttempt.IsZero() && now.Sub(c.lastAttempt) < c.minInterval {
		c.mu.Unlock()
		return ErrJWKSThrottled
	}
	c.lastAttempt = now
	c.mu.Unlock()
	return c.load(ctx, now)
}

// load fetches and installs the set; the caller holds fetchSem and has recorded the attempt.
func (c *jwksCache) load(ctx context.Context, now time.Time) error {
	keys, reason, err := c.fetch(ctx)
	if err != nil {
		c.log.Warn("jwks refresh failed; keeping the last key set", "host", c.host, "reason", reason)
		return fmt.Errorf("%w: %s", ErrJWKSFetch, reason)
	}
	c.mu.Lock()
	c.keys = keys
	c.fetchedAt = now
	c.mu.Unlock()
	c.log.Info("jwks refreshed", "host", c.host, "keys", len(keys))
	return nil
}

// refreshBackground starts a refresh without ever making the caller wait: it
// does nothing when a fetch is already running or the last attempt (successful
// or not) is younger than minInterval. The fetch runs in one short-lived
// goroutine owned by the cache, with its own context bounded by jwksTimeout (not
// the request's cancellation, which may end first and cut the fetch); it holds fetchSem, so
// at most one exists, and it always ends within jwksTimeout.
func (c *jwksCache) refreshBackground(parent context.Context) {
	select {
	case c.fetchSem <- struct{}{}:
	default:
		return
	}
	now := c.now()
	c.mu.Lock()
	if !c.lastAttempt.IsZero() && now.Sub(c.lastAttempt) < c.minInterval {
		c.mu.Unlock()
		<-c.fetchSem
		return
	}
	c.lastAttempt = now
	c.mu.Unlock()
	go func() {
		defer func() { <-c.fetchSem }()
		ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), jwksTimeout)
		defer cancel()
		_ = c.load(ctx, now)
	}()
}

// fetch does the HTTP exchange. The returned reason is a fixed word, safe to log.
func (c *jwksCache) fetch(ctx context.Context) (map[string]*rsa.PublicKey, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.url, nil)
	if err != nil {
		return nil, "bad request", err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := c.client.Do(req)
	if err != nil {
		switch {
		case errors.Is(err, context.Canceled):
			return nil, "canceled", err
		case errors.Is(err, context.DeadlineExceeded):
			return nil, "timeout", err
		}
		var ue *url.Error
		if errors.As(err, &ue) && ue.Timeout() {
			return nil, "timeout", err
		}
		return nil, "request failed", err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Sprintf("status %d", resp.StatusCode), errors.New("status")
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, jwksMaxBytes+1))
	if err != nil {
		return nil, "read failed", err
	}
	if len(body) > jwksMaxBytes {
		return nil, "response too large", errors.New("too large")
	}
	keys, err := parseJWKS(body)
	if err != nil {
		return nil, "invalid key set", err
	}
	return keys, "", nil
}

// jwk is the part of a JSON Web Key that is looked at.
type jwk struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Use string `json:"use"`
	Alg string `json:"alg"`
	N   string `json:"n"`
	E   string `json:"e"`
}

// parseJWKS extracts the usable keys of a JWKS document: RSA, with a kid, for
// signatures ("use" absent or "sig", "alg" absent or RS256), 2048 to 8192 bits,
// a sane public exponent. Anything else is skipped, not an error, since real
// key sets mix key types; a set with no usable key is an error so that a
// corrupted answer never replaces a good set. The first key of a duplicated kid wins.
func parseJWKS(body []byte) (map[string]*rsa.PublicKey, error) {
	var doc struct {
		Keys []json.RawMessage `json:"keys"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return nil, errors.New("not a JWKS document")
	}
	if len(doc.Keys) > jwksMaxEntries {
		doc.Keys = doc.Keys[:jwksMaxEntries]
	}
	out := make(map[string]*rsa.PublicKey, len(doc.Keys))
	for _, raw := range doc.Keys {
		var k jwk
		if json.Unmarshal(raw, &k) != nil {
			continue
		}
		if k.Kty != "RSA" || k.Kid == "" || len(k.Kid) > jwtKidMax || (k.Use != "" && k.Use != "sig") || (k.Alg != "" && k.Alg != algRS256) {
			continue
		}
		if _, dup := out[k.Kid]; dup {
			continue
		}
		if pub, ok := rsaFromJWK(k); ok {
			out[k.Kid] = pub
		}
	}
	if len(out) == 0 {
		return nil, errors.New("no usable RSA key")
	}
	return out, nil
}

func rsaFromJWK(k jwk) (*rsa.PublicKey, bool) {
	nb, err1 := base64.RawURLEncoding.DecodeString(strings.TrimRight(k.N, "="))
	eb, err2 := base64.RawURLEncoding.DecodeString(strings.TrimRight(k.E, "="))
	if err1 != nil || err2 != nil || len(nb) == 0 || len(eb) == 0 || len(eb) > 4 {
		return nil, false
	}
	n := new(big.Int).SetBytes(nb)
	if bits := n.BitLen(); bits < jwksMinRSABits || bits > jwksMaxRSABits {
		return nil, false
	}
	e := new(big.Int).SetBytes(eb)
	if !e.IsInt64() || e.Int64() < 3 || e.Int64() > 1<<31-1 || e.Bit(0) == 0 {
		return nil, false
	}
	return &rsa.PublicKey{N: n, E: int(e.Int64())}, true
}
