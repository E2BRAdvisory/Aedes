// Package turn issues ephemeral TURN credentials and the ICE server list ([01] 4.4).
//
// The scheme is the coturn "TURN REST API" / use-auth-secret one: the username is
// "<expiry unix seconds>:<id>" and the password is base64(HMAC-SHA1(secret, username)).
// The static secret (config.Secret) never leaves this package: not in a response, an
// error, a log line or any String/GoString/LogValue rendering.
package turn

import (
	"crypto/hmac"
	"crypto/sha1" // #nosec G505 -- HMAC-SHA1 is mandated by the coturn use-auth-secret protocol
	"encoding/base64"
	"strconv"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// Username returns the coturn REST username for a credential that expires at expiry.
// id is a session or random identifier (a UUIDv7); it must not carry personal data.
func Username(expiry time.Time, id string) string {
	return strconv.FormatInt(expiry.Unix(), 10) + ":" + id
}

// Password returns base64(HMAC-SHA1(secret, username)), the credential coturn expects.
// An unset secret yields "" (never a credential derived from an empty key).
//
//aedes:secret-result
func Password(secret config.Secret, username string) string {
	if !secret.IsSet() {
		return ""
	}
	m := hmac.New(sha1.New, []byte(secret.Reveal())) // #nosec G401 -- coturn protocol
	_, _ = m.Write([]byte(username))                 // hash.Hash.Write never fails
	return base64.StdEncoding.EncodeToString(m.Sum(nil))
}
