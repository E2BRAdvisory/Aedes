package auth

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// keyringGoldenRoot is a fixed root (33 bytes) for the golden vectors.
const keyringGoldenRoot = "aedes-test-root-0123456789abcdef!"

// keyringGolden are the expected subkeys for keyringGoldenRoot, hex. They were
// computed outside Go (Python hmac/hashlib: PRK = HMAC(salt="aedes", root),
// OKM = HMAC(PRK, "aedes/v1/<purpose>" || 0x01)), so they pin the derivation
// (salt, info prefix, hash, output length) against drift of this code.
var keyringGolden = map[Purpose]string{
	PurposeJWTPeer:       "d2d75a20d8cb47eedf467205f50688b90d1e63ee7255f9e8aca81d31c84fe873",
	PurposeSessionCookie: "a5b528f594792964eb096b6d8ddbc4ab8655166c5ec96fa226e4931d4eb227b2",
	PurposeOIDCState:     "5288f7f347259f028fb3f4f2fa8ab032d105d13c0f9ab699e3622da4d7f12c8a",
	PurposeSvcCreateRoom: "9405f30fdd7f112b568350e136f185ba91dd4b698356bad08aadc913d54e818f",
	PurposeSvcIdentity:   "397e2f1957c59640023ca7bed847a3afcebe70515357aa11fabc83ac8c04e172",
	PurposeSvcPresenter:  "601694ade1fd15f571fe48598b6755478a8a63d501856b6a1511cb71e97a901e",
	PurposeBreakout:      "9040d347e54d8ac7ebdce7426904091ca70cf7970d2b435e7c4831b19006e3d8",
	PurposeMattermost:    "40b001d039f9ece3b2bafe893df707b02fd9691b23dffe4d4d80d54fd35563cb",
	PurposeAPI:           "5ff43e49f0b42a60b1afa8c831c6f918f9f5721f9b61b1ba308a286af6a1e3ce",
	PurposeICETest:       "44482357219b77aff5ceda5a3417eecd0141406cb6a443afa98283f48243afde",
}

// keyringRefHKDF is an independent HKDF-SHA256 (RFC 5869) built on crypto/hmac
// only: the oracle the stdlib-backed Keyring is compared with.
func keyringRefHKDF(ikm, salt, info []byte, length int) []byte {
	ext := hmac.New(sha256.New, salt)
	ext.Write(ikm)
	prk := ext.Sum(nil)
	var okm, prev []byte
	for i := byte(1); len(okm) < length; i++ {
		m := hmac.New(sha256.New, prk)
		m.Write(prev)
		m.Write(info)
		m.Write([]byte{i})
		prev = m.Sum(nil)
		okm = append(okm, prev...)
	}
	return okm[:length]
}

func keyringMustHex(t testing.TB, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func keyringNew(t testing.TB, root string) *Keyring {
	t.Helper()
	k, err := NewKeyring(config.Secret(root))
	if err != nil {
		t.Fatalf("NewKeyring: %v", err)
	}
	return k
}

// TestKeyringRFC5869Vector validates the oracle itself against RFC 5869 test
// case 1 (SHA-256), so the comparison below is not circular.
func TestKeyringRFC5869Vector(t *testing.T) {
	ikm := keyringMustHex(t, "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b")
	salt := keyringMustHex(t, "000102030405060708090a0b0c")
	info := keyringMustHex(t, "f0f1f2f3f4f5f6f7f8f9")
	want := keyringMustHex(t, "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865")
	if got := keyringRefHKDF(ikm, salt, info, 42); !bytes.Equal(got, want) {
		t.Fatalf("reference HKDF disagrees with RFC 5869 A.1:\n got %x\nwant %x", got, want)
	}
}

func TestKeyringGoldenVectors(t *testing.T) {
	k := keyringNew(t, keyringGoldenRoot)
	if len(keyringGolden) != len(Purposes()) {
		t.Fatalf("golden table has %d purposes, Purposes() has %d", len(keyringGolden), len(Purposes()))
	}
	for _, p := range Purposes() {
		t.Run(string(p), func(t *testing.T) {
			want, ok := keyringGolden[p]
			if !ok {
				t.Fatalf("no golden vector for %q", p)
			}
			got := k.Key(p)
			if hex.EncodeToString(got) != want {
				t.Errorf("Key(%q) = %x, want %s", p, got, want)
			}
			ref := keyringRefHKDF([]byte(keyringGoldenRoot), []byte("aedes"), []byte("aedes/v1/"+string(p)), 32)
			if !bytes.Equal(got, ref) {
				t.Errorf("Key(%q) = %x differs from the independent HKDF %x", p, got, ref)
			}
		})
	}
}

func TestKeyringPurposesMatchSpec(t *testing.T) {
	want := []string{"jwt-peer", "session-cookie", "oidc-state", "svc-create-room", "svc-identity",
		"svc-presenter", "breakout", "mattermost", "api", "icetest"}
	got := Purposes()
	if len(got) != len(want) {
		t.Fatalf("Purposes() = %v, want %v", got, want)
	}
	for i, p := range got {
		if string(p) != want[i] || !p.Valid() {
			t.Errorf("Purposes()[%d] = %q (valid=%v), want %q", i, p, p.Valid(), want[i])
		}
	}
	got[0] = "tampered"
	if Purposes()[0] != PurposeJWTPeer {
		t.Error("Purposes() returned the internal slice")
	}
}

func TestKeyringDistinctPurposesNeverEqual(t *testing.T) {
	k := keyringNew(t, keyringGoldenRoot)
	seen := map[string]Purpose{}
	for _, p := range Purposes() {
		key := k.Key(p)
		if len(key) != 32 {
			t.Errorf("Key(%q) has %d bytes, want 32", p, len(key))
		}
		if other, dup := seen[string(key)]; dup {
			t.Errorf("purposes %q and %q derive the same key", other, p)
		}
		seen[string(key)] = p
	}
}

func TestKeyringDeterministicAndRootDependent(t *testing.T) {
	a1, a2 := keyringNew(t, keyringGoldenRoot), keyringNew(t, keyringGoldenRoot)
	b := keyringNew(t, keyringGoldenRoot+"x")
	for _, p := range Purposes() {
		if !bytes.Equal(a1.Key(p), a2.Key(p)) {
			t.Errorf("%q: same root, different keys", p)
		}
		if bytes.Equal(a1.Key(p), b.Key(p)) {
			t.Errorf("%q: different roots, same key", p)
		}
	}
}

func TestKeyringKeyReturnsCopy(t *testing.T) {
	k := keyringNew(t, keyringGoldenRoot)
	first := k.Key(PurposeAPI)
	for i := range first {
		first[i] = 0
	}
	if got := hex.EncodeToString(k.Key(PurposeAPI)); got != keyringGolden[PurposeAPI] {
		t.Fatalf("mutating a returned key changed the keyring: %s", got)
	}
	if a, b := k.Key(PurposeAPI), k.Key(PurposeAPI); &a[0] == &b[0] {
		t.Error("two calls share a backing array")
	}
}

func TestKeyringRejectsBadRoot(t *testing.T) {
	tests := []struct {
		name string
		root string
		want error
	}{
		{"empty", "", ErrRootSecretUnset},
		{"one byte", "x", ErrRootSecretTooShort},
		{"31 bytes", strings.Repeat("k", 31), ErrRootSecretTooShort},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			k, err := NewKeyring(config.Secret(tt.root))
			if k != nil || !errors.Is(err, tt.want) {
				t.Fatalf("NewKeyring = (%v, %v), want (nil, %v)", k, err, tt.want)
			}
			if tt.root != "" && strings.Contains(err.Error(), tt.root) {
				t.Errorf("error repeats the secret: %v", err)
			}
		})
	}
	if _, err := NewKeyring(config.Secret(strings.Repeat("k", 32))); err != nil {
		t.Errorf("a 32-byte root must be accepted: %v", err)
	}
}

func TestKeyringUnknownPurposePanics(t *testing.T) {
	k := keyringNew(t, keyringGoldenRoot)
	for _, p := range []Purpose{"", "unknown", "JWT-PEER", "aedes/v1/api", "api "} {
		func() {
			defer func() {
				r := recover()
				if r == nil {
					t.Errorf("Key(%q) did not panic", p)
					return
				}
				if msg := fmt.Sprint(r); strings.Contains(msg, keyringGoldenRoot) {
					t.Errorf("panic message leaks the root: %s", msg)
				}
			}()
			k.Key(p)
		}()
	}
	// A zero or nil Keyring must not hand out zero keys.
	for name, kr := range map[string]*Keyring{"nil": nil, "zero": {}} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s keyring: Key did not panic", name)
				}
			}()
			kr.Key(PurposeAPI)
		}()
	}
}

func TestKeyringParsePurpose(t *testing.T) {
	for _, p := range Purposes() {
		if got, ok := ParsePurpose(string(p)); !ok || got != p {
			t.Errorf("ParsePurpose(%q) = (%q, %v)", p, got, ok)
		}
	}
	for _, s := range []string{"", "Api", "jwt_peer", "x"} {
		if _, ok := ParsePurpose(s); ok {
			t.Errorf("ParsePurpose(%q) accepted", s)
		}
	}
}

func TestKeyringTokenType(t *testing.T) {
	if ClaimType != "typ" {
		t.Errorf("ClaimType = %q", ClaimType)
	}
	seen := map[string]bool{}
	for _, p := range Purposes() {
		if p.TokenType() != string(p) {
			t.Errorf("TokenType(%q) = %q", p, p.TokenType())
		}
		if seen[p.TokenType()] {
			t.Errorf("duplicate TokenType %q", p.TokenType())
		}
		seen[p.TokenType()] = true
	}
}

// TestKeyringNeverPrintsSecrets renders the keyring through every channel that
// can reach a log or a dump and checks that neither the root nor any subkey
// shows up, in raw, hex or base64 form.
func TestKeyringNeverPrintsSecrets(t *testing.T) {
	k := keyringNew(t, keyringGoldenRoot)
	forbidden := []string{keyringGoldenRoot, hex.EncodeToString([]byte(keyringGoldenRoot))}
	for _, h := range keyringGolden {
		forbidden = append(forbidden, h)
	}

	var logs bytes.Buffer
	slog.New(slog.NewJSONHandler(&logs, nil)).Info("keyring", "k", k, "kv", *k)
	var textLogs bytes.Buffer
	slog.New(slog.NewTextHandler(&textLogs, nil)).Info("keyring", "k", k)

	js, err := json.Marshal(map[string]any{"ptr": k, "val": *k})
	if err != nil {
		t.Fatal(err)
	}
	yamlv, err := k.MarshalYAML()
	if err != nil {
		t.Fatal(err)
	}
	txt, err := k.MarshalText()
	if err != nil {
		t.Fatal(err)
	}

	outputs := map[string]string{
		"%v ptr": fmt.Sprintf("%v", k), "%+v ptr": fmt.Sprintf("%+v", k), "%#v ptr": fmt.Sprintf("%#v", k),
		"%s ptr": fmt.Sprintf("%s", k), "%x ptr": fmt.Sprintf("%x", k), "%d ptr": fmt.Sprintf("%d", k),
		"%v val": fmt.Sprintf("%v", *k), "%+v val": fmt.Sprintf("%+v", *k), "%#v val": fmt.Sprintf("%#v", *k),
		"%x val": fmt.Sprintf("%x", *k), "String": k.String(), "GoString": k.GoString(),
		"json": string(js), "yaml": fmt.Sprint(yamlv), "text": string(txt),
		"slog json": logs.String(), "slog text": textLogs.String(),
		"struct": fmt.Sprintf("%v", struct{ K *Keyring }{k}),
	}
	for name, out := range outputs {
		if !strings.Contains(out, "REDACTED") {
			t.Errorf("%s: not redacted: %q", name, out)
		}
		for _, f := range forbidden {
			if strings.Contains(out, f) {
				t.Errorf("%s leaks %q", name, f)
			}
		}
	}
}

// TestKeyringDoesNotRetainRoot checks the structural claim of the Keyring
// godoc: the only state is the derived subkeys, so the root cannot be read back.
func TestKeyringDoesNotRetainRoot(t *testing.T) {
	k := keyringNew(t, keyringGoldenRoot)
	if len(k.keys) != len(Purposes()) {
		t.Fatalf("keyring holds %d entries, want %d", len(k.keys), len(Purposes()))
	}
	for p, v := range k.keys {
		if bytes.Contains(v[:], []byte(keyringGoldenRoot[:16])) {
			t.Errorf("%q key contains root material", p)
		}
	}
}
