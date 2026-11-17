// Package auth holds the identity and key material of Aedes: the Principal bound
// to a session, and the per-purpose subkeys derived from the root secret.
//
// keys.go implements the key hierarchy of 01 section 4.3 (R14); principal.go
// holds the Principal type that the room domain is allowed to import.
package auth

import (
	"crypto/hkdf"
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// Purpose names one use of a derived key. Every purpose has its own subkey, so a
// token or sealed value produced for one purpose can never verify for another.
type Purpose string

// The closed set of purposes (01 section 4.3). Adding one is a spec change: it
// also needs a line in purposes below and in the golden vectors of the tests.
const (
	PurposeJWTPeer       Purpose = "jwt-peer"        // peer JWTs minted by /api/v1/token (HS256)
	PurposeSessionCookie Purpose = "session-cookie"  // host/OIDC session cookie (AES-256-GCM)
	PurposeOIDCState     Purpose = "oidc-state"      // OIDC state + PKCE verifier cookie (AEAD)
	PurposeSvcCreateRoom Purpose = "svc-create-room" // createRoom service token (HS256)
	PurposeSvcIdentity   Purpose = "svc-identity"    // OIDC identity token (HS256)
	PurposeSvcPresenter  Purpose = "svc-presenter"   // OIDC presenter token (HS256)
	PurposeBreakout      Purpose = "breakout"        // breakout tickets (HS256)
	PurposeMattermost    Purpose = "mattermost"      // Mattermost secure join URL token (HS256)
	PurposeAPI           Purpose = "api"             // room-scoped REST apiToken (HS256)
	PurposeICETest       Purpose = "icetest"         // rate-limit key salt for /icetest (not a token)
)

// ClaimType is the name of the JWT claim that carries the purpose a token was
// minted for. A verifier derives the key for the purpose it expects AND checks
// that the claim equals that purpose's TokenType: two independent barriers.
const ClaimType = "typ"

const (
	// keyLen is the length of every derived key: one HMAC-SHA256 block, which is
	// also the right size for an HS256 secret and for AES-256.
	keyLen = 32
	// minRootBytes is the shortest root accepted. config validates auth.secret
	// (length and entropy) at load time; this is the last line of defence for a
	// Keyring built from something that did not go through config.Load.
	minRootBytes = 32
	// hkdfSalt and infoPrefix fix the derivation: HKDF-SHA256(ikm=root,
	// salt="aedes", info="aedes/v1/<purpose>").
	hkdfSalt   = "aedes"
	infoPrefix = "aedes/v1/"

	redactedKeyring = "[REDACTED keyring]"
)

// purposes lists every Purpose in the order of the spec table.
var purposes = [...]Purpose{
	PurposeJWTPeer, PurposeSessionCookie, PurposeOIDCState, PurposeSvcCreateRoom,
	PurposeSvcIdentity, PurposeSvcPresenter, PurposeBreakout, PurposeMattermost,
	PurposeAPI, PurposeICETest,
}

// Purposes returns every known purpose in spec order. The slice is a copy.
func Purposes() []Purpose { return append([]Purpose(nil), purposes[:]...) }

// ParsePurpose converts an untrusted string (for example the typ claim of a
// token) into a Purpose. Use it instead of a bare Purpose(s) conversion: Keyring.Key
// panics on a purpose it does not know.
func ParsePurpose(s string) (Purpose, bool) {
	p := Purpose(s)
	return p, p.Valid()
}

// Valid reports whether p is one of the known purposes.
func (p Purpose) Valid() bool {
	for _, k := range purposes {
		if p == k {
			return true
		}
	}
	return false
}

// TokenType is the value of the typ claim (ClaimType) of a token minted for p:
// the purpose itself. Purposes that are not tokens (session-cookie, oidc-state,
// icetest) have a TokenType too, so a sealed value can carry it the same way.
func (p Purpose) TokenType() string { return string(p) }

// Sentinel errors of NewKeyring. They never carry the secret.
var (
	// ErrRootSecretUnset: the root secret is empty.
	ErrRootSecretUnset = errors.New("auth: root secret is not set")
	// ErrRootSecretTooShort: the root secret is shorter than minRootBytes.
	ErrRootSecretTooShort = errors.New("auth: root secret is too short")
)

// Keyring holds the subkeys derived from the root secret (auth.secret).
//
// The root is used once, in NewKeyring, and is not stored: every subkey is
// derived up front, so nothing in a Keyring can be turned back into the root
// (HKDF is one-way) and there is no derivation left on the request path. A
// Keyring is immutable and safe for concurrent use.
//
// Every textual rendering (fmt with any verb, JSON, YAML, slog) is redacted, so
// a Keyring that ends up in a log line or a debug dump leaks neither the root
// nor the subkeys. Copying a Keyring by value is fine for the same reason.
//
//aedes:secret
type Keyring struct {
	keys map[Purpose][keyLen]byte
}

// NewKeyring derives the subkeys of every Purpose from root. It fails with
// ErrRootSecretUnset or ErrRootSecretTooShort (errors.Is) when root is empty
// or shorter than 32 bytes; entropy is validated earlier, by config.
func NewKeyring(root config.Secret) (*Keyring, error) {
	if !root.IsSet() {
		return nil, ErrRootSecretUnset
	}
	ikm := []byte(root.Reveal())
	defer clear(ikm)
	if len(ikm) < minRootBytes {
		return nil, fmt.Errorf("%w: %d bytes, at least %d required", ErrRootSecretTooShort, len(ikm), minRootBytes)
	}
	keys := make(map[Purpose][keyLen]byte, len(purposes))
	for _, p := range purposes {
		okm, err := hkdf.Key(sha256.New, ikm, []byte(hkdfSalt), infoPrefix+string(p), keyLen)
		if err != nil {
			// Not reachable for a 32-byte output; reported rather than ignored.
			return nil, fmt.Errorf("auth: derive %q key: %w", p, err)
		}
		keys[p] = [keyLen]byte(okm)
	}
	return &Keyring{keys: keys}, nil
}

// Key returns the 32-byte subkey of p as a fresh copy: the caller may keep it
// or wipe it without affecting the Keyring.
//
// An unknown purpose, or a Keyring that was not built by NewKeyring, panics.
// Purposes are the compile-time constants above, so reaching the panic is a
// programming error that must fail loudly at the first call rather than hand
// out a wrong key or a zero key. Never convert untrusted input with Purpose(s):
// go through ParsePurpose.
//
// The result is key material, not a value to compare: a MAC computed with it is
// compared with hmac.Equal, never with ==/bytes.Equal (the Fix 11 gate treats
// the result as a secret).
//
//aedes:secret-result
func (k *Keyring) Key(p Purpose) []byte {
	if k == nil || len(k.keys) == 0 {
		panic("auth: Keyring.Key on a Keyring not built by NewKeyring")
	}
	key, ok := k.keys[p]
	if !ok {
		panic(fmt.Sprintf("auth: Keyring.Key: unknown purpose %q", string(p)))
	}
	return key[:]
}

// String redacts the keyring.
func (Keyring) String() string { return redactedKeyring }

// GoString redacts the keyring for %#v.
func (Keyring) GoString() string { return "auth.Keyring{" + redactedKeyring + "}" }

// Format redacts the keyring for every fmt verb (%v, %+v, %x, %d, ...).
func (Keyring) Format(f fmt.State, _ rune) { _, _ = f.Write([]byte(redactedKeyring)) }

// MarshalJSON redacts the keyring.
func (Keyring) MarshalJSON() ([]byte, error) { return []byte(`"` + redactedKeyring + `"`), nil }

// MarshalText redacts the keyring (encoding.TextMarshaler consumers).
func (Keyring) MarshalText() ([]byte, error) { return []byte(redactedKeyring), nil }

// MarshalYAML redacts the keyring.
func (Keyring) MarshalYAML() (any, error) { return redactedKeyring, nil }

// LogValue redacts the keyring for slog.
func (Keyring) LogValue() slog.Value { return slog.StringValue(redactedKeyring) }
