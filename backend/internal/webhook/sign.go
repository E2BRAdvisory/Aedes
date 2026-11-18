package webhook

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// Outbound webhook signature ([04] webhooks): the header
//
//	X-Aedes-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>." + RAW_BODY)>
//
// is computed over the exact bytes sent. During a secret rotation the header carries one
// v1= entry per secret (current first); a receiver accepts the delivery when any of them
// matches. Receivers verify in constant time and reject |now - t| > SignatureTolerance.

// SignatureHeader is the name of the signature header.
const SignatureHeader = "X-Aedes-Signature"

// SignatureTolerance is the replay window receivers should apply ([04]).
const SignatureTolerance = 300 * time.Second

// Sign returns hex(HMAC-SHA256(secret, "<t>." + body)).
func Sign(secret config.Secret, t int64, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret.Reveal()))
	mac.Write([]byte(strconv.FormatInt(t, 10)))
	mac.Write([]byte{'.'})
	mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

// SignatureValue builds the header value for the given secrets (empty secrets are skipped).
// With no usable secret it returns "".
func SignatureValue(t int64, body []byte, secrets ...config.Secret) string {
	var b strings.Builder
	n := 0
	for _, s := range secrets {
		if !s.IsSet() {
			continue
		}
		if n == 0 {
			b.WriteString("t=")
			b.WriteString(strconv.FormatInt(t, 10))
		}
		b.WriteString(",v1=")
		b.WriteString(Sign(s, t, body))
		n++
	}
	return b.String()
}

// Errors of VerifySignature.
var (
	ErrSignatureFormat  = errors.New("webhook: malformed signature header")
	ErrSignatureStale   = errors.New("webhook: signature timestamp outside the tolerance window")
	ErrSignatureInvalid = errors.New("webhook: signature mismatch")
)

// VerifySignature is the receiver side, shipped as the reference implementation (and used by
// the tests): it parses the header, enforces the tolerance window around now and compares
// every v1 entry against every secret with hmac.Equal (constant time in the MAC value).
func VerifySignature(header string, body []byte, secrets []config.Secret, now time.Time, tolerance time.Duration) error {
	var t int64
	var haveT bool
	var macs [][]byte
	for _, part := range strings.Split(header, ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			return ErrSignatureFormat
		}
		switch k {
		case "t":
			n, err := strconv.ParseInt(v, 10, 64)
			if err != nil || haveT {
				return ErrSignatureFormat
			}
			t, haveT = n, true
		case "v1":
			m, err := hex.DecodeString(v)
			if err != nil {
				return ErrSignatureFormat
			}
			macs = append(macs, m)
		}
	}
	if !haveT || len(macs) == 0 {
		return ErrSignatureFormat
	}
	if d := now.Sub(time.Unix(t, 0)); d > tolerance || d < -tolerance {
		return ErrSignatureStale
	}
	matched := false
	for _, s := range secrets {
		want, err := hex.DecodeString(Sign(s, t, body))
		if err != nil {
			continue
		}
		for _, m := range macs {
			if hmac.Equal(m, want) {
				matched = true // no early exit: the loop time does not depend on which one matched
			}
		}
	}
	if !matched {
		return ErrSignatureInvalid
	}
	return nil
}
