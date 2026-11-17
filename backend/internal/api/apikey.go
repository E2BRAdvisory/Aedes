package api

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"log/slog"
	"net/http"
	"strings"
	"sync/atomic"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Messages of the two legacy errors, as in [04] (MiroTalk-compatible).
const (
	unauthorizedMessage     = "Unauthorized!"
	endpointDisabledMessage = "This endpoint has been disabled. Please contact the administrator for further information."
)

type apiKeyNameCtx struct{}

// APIKeyName returns the name of the API key that authenticated the request
// (api.keys[].name). It is set only after the key has been verified, so it is
// safe to use as a rate-limit dimension (middleware.WithKeyName) and in logs:
// it is the name, never the key.
func APIKeyName(ctx context.Context) (string, bool) {
	n, ok := ctx.Value(apiKeyNameCtx{}).(string)
	return n, ok && n != ""
}

// KeyNameOf adapts APIKeyName to the signature of middleware.WithKeyName:
// the verified key name, or "" for an anonymous, unknown or wrong key.
func KeyNameOf(r *http.Request) string {
	n, _ := APIKeyName(r.Context())
	return n
}

type keyEntry struct {
	name   string
	digest [sha256.Size]byte
}

type guardState struct {
	keys     []keyEntry
	disabled map[string]struct{} // lower-cased endpoint names
	enabled  bool
}

// Guard holds the API-key list and the disabled-endpoint list of api.*. Keys
// are kept only as SHA-256 digests; a candidate is hashed and compared with
// every digest in constant time, so neither the length of a key nor the
// position of a match is observable. Apply swaps the state atomically (config
// reload); the zero value rejects every key.
type Guard struct {
	state  atomic.Pointer[guardState]
	logger *slog.Logger
}

// NewGuard builds a Guard from cfg. logger may be nil.
func NewGuard(cfg config.APIConfig, logger *slog.Logger) *Guard {
	if logger == nil {
		logger = slog.Default()
	}
	g := &Guard{logger: logger}
	g.Apply(cfg)
	return g
}

// Apply installs the keys and the disabled list of cfg. Keys with an empty
// value never authenticate. cfg.Enabled == false disables every endpoint
// that goes through Endpoint.
func (g *Guard) Apply(cfg config.APIConfig) {
	st := &guardState{enabled: cfg.Enabled, disabled: make(map[string]struct{}, len(cfg.Disabled))}
	for _, k := range cfg.Keys {
		if !k.Key.IsSet() {
			continue
		}
		st.keys = append(st.keys, keyEntry{name: k.Name, digest: sha256.Sum256([]byte(k.Key.Reveal()))})
	}
	for _, d := range cfg.Disabled {
		if d = strings.ToLower(strings.TrimSpace(d)); d != "" {
			st.disabled[d] = struct{}{}
		}
	}
	g.state.Store(st)
}

// extractKey returns the candidate key of an Authorization header: the raw
// value or "Bearer <key>".
func extractKey(h string) string {
	h = strings.TrimSpace(h)
	if len(h) > 7 && strings.EqualFold(h[:7], "bearer ") {
		h = strings.TrimSpace(h[7:])
	}
	return h
}

// Verify returns the name of the key matching candidate. Every stored digest
// is compared, with no early exit.
func (g *Guard) Verify(candidate string) (string, bool) {
	st := g.state.Load()
	if st == nil || candidate == "" {
		return "", false
	}
	sum := sha256.Sum256([]byte(candidate))
	name, found := "", 0
	for _, k := range st.keys {
		if subtle.ConstantTimeCompare(sum[:], k.digest[:]) == 1 {
			name, found = k.name, 1
		}
	}
	return name, found == 1
}

// Identify is the non-rejecting first step of an API-key group: when the
// request carries a valid key, the key name is stored in the context (and in
// the request logger attributes); otherwise the request goes on anonymous.
// Mount it BEFORE the rate-limit class of the group so that WithKeyName only
// ever sees verified names, and RequireKey after it.
func (g *Guard) Identify(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if h := r.Header.Get("Authorization"); h != "" {
			if name, ok := g.Verify(extractKey(h)); ok {
				r = r.WithContext(context.WithValue(r.Context(), apiKeyNameCtx{}, name))
			}
		}
		next.ServeHTTP(w, r)
	})
}

// RequireKey rejects with 401 auth.invalid_api_key (WWW-Authenticate: Bearer)
// unless Identify verified a key. It does not verify by itself.
func (g *Guard) RequireKey(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name, ok := APIKeyName(r.Context())
		if !ok {
			w.Header().Set("WWW-Authenticate", "Bearer")
			logging.FromContext(r.Context(), g.logger).Info("api key rejected", logging.ErrCode(protocol.CodeAuthInvalidAPIKey))
			WriteError(w, r, protocol.CodeAuthInvalidAPIKey, unauthorizedMessage, nil)
			return
		}
		logging.FromContext(r.Context(), g.logger).Debug("api key accepted", slog.String("key_name", name))
		next.ServeHTTP(w, r)
	})
}

// Disabled reports whether the endpoint name (the path segment after /api/v1/,
// e.g. "token", "meetings") is switched off by api.disabled or api.enabled.
func (g *Guard) Disabled(name string) bool {
	st := g.state.Load()
	if st == nil || !st.enabled {
		return true
	}
	_, off := st.disabled[strings.ToLower(name)]
	return off
}

// Endpoint returns a middleware answering 403 api.endpoint_disabled when the
// named endpoint is disabled. Compose it AFTER RequireKey so that an
// unauthenticated caller learns nothing about the configuration. The state is
// read per request, so a reload takes effect at once.
//
// api.enabled=false is not described in [04]: it is interpreted as "every
// endpoint behind Endpoint answers 403 api.endpoint_disabled".
func (g *Guard) Endpoint(name string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if g.Disabled(name) {
				WriteError(w, r, protocol.CodeAPIEndpointDisabled, endpointDisabledMessage, nil)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}
