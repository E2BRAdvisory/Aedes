// Package violation is a fixture for TestSecretCompareDetectsForbiddenForms: every line that ends in a `// want` comment is a
// comparison on a secret that the check must report, and the check must report nothing else. It is not part of ./... (testdata),
// the test loads it explicitly.
package violation

import (
	"bytes"
	"reflect"
	"slices"
	"strings"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// Token is a derived credential declared secret through the marker below.
//
//aedes:secret
type Token string

// Key is a derived key declared secret through the marker below.
//
//aedes:secret
type Key [32]byte

// Pair holds a secret by value, so comparing pairs compares the secret.
type Pair struct {
	Name   string
	Secret config.Secret
}

func Equal(a, b config.Secret) bool {
	return a == b // want
}

func NotEqual(a config.Secret, candidate string) bool {
	return a != config.Secret(candidate) // want
}

func Ordered(a, b config.Secret) bool {
	return a < b // want
}

func ThroughReveal(a config.Secret, supplied string) bool {
	return a.Reveal() == supplied // want
}

func ThroughVariable(a config.Secret, supplied string) bool {
	revealed := a.Reveal()
	return revealed == supplied // want
}

func ThroughConversion(a config.Secret, supplied []byte) bool {
	return bytes.Equal([]byte(a), supplied) // want
}

func BytesEqual(a config.Secret, supplied string) bool {
	return bytes.Equal([]byte(a.Reveal()), []byte(supplied)) // want
}

func EqualFold(a config.Secret, supplied string) bool {
	return strings.EqualFold(a.Reveal(), supplied) // want
}

func Compare(a config.Secret, supplied string) int {
	return strings.Compare(string(a), supplied) // want
}

func SliceEqual(a, b []config.Secret) bool {
	return slices.Equal(a, b) // want
}

func Contains(all []config.Secret, one config.Secret) bool {
	return slices.Contains(all, one) // want
}

func Deep(a, b config.Secret) bool {
	return reflect.DeepEqual(a, b) // want
}

func Switch(a config.Secret) string {
	switch a { // want
	case "letmein":
		return "bad"
	}
	return "ok"
}

func MarkerType(a, b Token) bool {
	return a == b // want
}

func MarkerArray(a, b Key) bool {
	return a == b // want
}

func Struct(a, b Pair) bool {
	return a == b // want
}

func Waiver(a, b config.Secret) bool {
	//aedes:allow-secret-compare
	return a == b // want
}

func TrailingWaiverDoesNotReachTheNextLine(a, b config.Secret) bool {
	_ = a.IsSet() //aedes:allow-secret-compare this excuses the line it is on, not the next one // want
	return a == b // want
}

// StaleWaiver has a waiver that suppresses nothing, which is itself a finding.
func StaleWaiver() int {
	//aedes:allow-secret-compare there is no comparison here // want
	return 1
}

// Alias is the same type as config.Secret.
type Alias = config.Secret

// Defined is a new type whose underlying type is a secret type.
type Defined config.Secret

// Ring hands out derived key bytes.
type Ring struct{}

// Key returns key material.
//
//aedes:secret-result
func (Ring) Key() []byte { return nil }

func ViaAlias(a, b Alias) bool {
	return a == b // want
}

func ViaDefined(a, b Defined) bool {
	return a == b // want
}

func ThroughPointer(p *config.Secret, x string) bool {
	return p.Reveal() == x // want
}

func SliceOfReveal(s config.Secret, x string) bool {
	return s.Reveal()[:] == x // want
}

func OneByte(s config.Secret) bool {
	return s.Reveal()[0] == 'a' // want
}

func Prefix(s config.Secret, x string) bool {
	return strings.HasPrefix(s.Reveal(), x) // want
}

func Suffix(s config.Secret, x string) bool {
	return strings.HasSuffix(s.Reveal(), x) // want
}

func Has(s config.Secret, x string) bool {
	return strings.Contains(s.Reveal(), x) // want
}

func Idx(s config.Secret, x string) int {
	return strings.Index(s.Reveal(), x) // want
}

func BytesPrefix(s config.Secret, x []byte) bool {
	return bytes.HasPrefix([]byte(s.Reveal()), x) // want
}

func BytesCompare(s config.Secret, x []byte) int {
	return bytes.Compare([]byte(s), x) // want
}

func ViaInterface(s config.Secret, x any) bool {
	return any(s) == x // want
}

func ViaInterfaceVariable(s config.Secret, x string) bool {
	var i any = s
	return i == x // want
}

func SecretResultCall(r Ring, x []byte) bool {
	return bytes.Equal(r.Key(), x) // want
}

func SecretResultVariable(r Ring, x []byte) bool {
	k := r.Key()
	return string(k) == string(x) // want
}
