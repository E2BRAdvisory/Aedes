// Package clean is a fixture for TestSecretCompareDetectsForbiddenForms: it uses secrets the allowed way and the check must
// report nothing.
package clean

import (
	"crypto/subtle"
	"strings"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// Token is a derived credential declared secret through the marker below.
//
//aedes:secret
type Token string

func Equal(a config.Secret, supplied string) bool {
	return a.Equal(supplied)
}

func ConstantTime(a config.Secret, supplied string) bool {
	return subtle.ConstantTimeCompare([]byte(a.Reveal()), []byte(supplied)) == 1
}

func Emptiness(a config.Secret, t Token) bool {
	return a == "" || a != "" && t == ""
}

func EmptinessSwitch(a config.Secret) string {
	switch a {
	case "":
		return "unset"
	}
	return "set"
}

func Unrelated(a config.Secret, name, other string) bool {
	_ = a
	return name == other || strings.EqualFold(name, other)
}

func SameValueTypeButNotSecret(x, y int) bool {
	return x == y
}

func PointerIdentity(a, b *config.Secret) bool {
	return a == b
}

func Waived(a, b config.Secret) bool {
	//aedes:allow-secret-compare both operands are test fixtures compared for equality of identity, not for authentication
	return a == b
}

func WaivedSameLine(a, b config.Secret) bool {
	return a == b //aedes:allow-secret-compare fixture: documents the same-line form of the waiver
}

// Ring hands out derived key bytes.
type Ring struct{}

// Key returns key material.
//
//aedes:secret-result
func (Ring) Key() []byte { return nil }

func MAC(r Ring, got []byte) bool {
	return subtle.ConstantTimeCompare(r.Key(), got) == 1
}

func LengthOfKey(r Ring) bool {
	return len(r.Key()) == 32
}

func LengthOnly(a config.Secret) bool {
	return len(a.Reveal()) == 32
}
