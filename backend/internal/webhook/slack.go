// Package webhook holds the outbound webhook dispatcher and the pure logic of
// the chat integrations (Slack and Mattermost slash commands). The HTTP
// handlers live in internal/api; this package never touches a ResponseWriter.
package webhook

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/url"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

const (
	// SlackSignatureVersion is the version prefix of Slack request signatures.
	SlackSignatureVersion = "v0"
	// SlackTimestampWindow is the anti-replay window: |now - timestamp| <= 300 s (Fix 11).
	SlackTimestampWindow = 5 * time.Minute
	// SlackMaxBodyBytes caps the raw body of a slash command request.
	SlackMaxBodyBytes int64 = 64 << 10
	// slackFieldMaxBytes caps every form field we look at.
	slackFieldMaxBytes = 4096
)

// ErrSlackSignature is the only verification failure: a missing secret, a bad
// or stale timestamp and a wrong signature are indistinguishable to callers.
var ErrSlackSignature = errors.New("slack: signature verification failed")

// ErrSlackForm reports a body that is not a slash command form.
var ErrSlackForm = errors.New("slack: malformed command form")

// SlackSignature computes "v0=" + hex(HMAC-SHA256(secret, "v0:<ts>:<body>")) over
// the raw body bytes. An unset secret yields "" (never a forgeable MAC).
func SlackSignature(secret config.Secret, timestamp string, body []byte) string {
	if !secret.IsSet() {
		return ""
	}
	mac := hmac.New(sha256.New, []byte(secret.Reveal()))
	mac.Write([]byte(SlackSignatureVersion + ":" + timestamp + ":"))
	mac.Write(body)
	return SlackSignatureVersion + "=" + hex.EncodeToString(mac.Sum(nil))
}

// VerifySlack checks the request signature over the RAW body (never a
// re-serialisation) and the timestamp window, in constant time. It returns
// ErrSlackSignature for every failure.
func VerifySlack(secret config.Secret, timestamp, signature string, body []byte, now time.Time) error {
	if !secret.IsSet() || len(timestamp) == 0 || len(timestamp) > 11 {
		return ErrSlackSignature
	}
	for i := 0; i < len(timestamp); i++ {
		if timestamp[i] < '0' || timestamp[i] > '9' {
			return ErrSlackSignature
		}
	}
	sec, err := strconv.ParseInt(timestamp, 10, 64)
	if err != nil {
		return ErrSlackSignature
	}
	delta := now.Sub(time.Unix(sec, 0))
	if delta < 0 {
		delta = -delta
	}
	if delta > SlackTimestampWindow {
		return ErrSlackSignature
	}
	want := SlackSignature(secret, timestamp, body)
	if !hmac.Equal([]byte(want), []byte(signature)) {
		return ErrSlackSignature
	}
	return nil
}

// SlackCommand is the part of the slash command form Aedes reads. Both fields
// are untrusted user input and are never echoed back.
type SlackCommand struct {
	Command string
	Text    string
}

// ParseSlackForm parses the (already verified) raw form body. `command` is
// required; the deprecated `token` field is ignored.
func ParseSlackForm(body []byte) (SlackCommand, error) {
	vals, err := url.ParseQuery(string(body))
	if err != nil {
		return SlackCommand{}, ErrSlackForm
	}
	c := SlackCommand{Command: vals.Get("command"), Text: vals.Get("text")}
	if c.Command == "" || !utf8.ValidString(c.Command) || !utf8.ValidString(c.Text) || len(c.Command) > slackFieldMaxBytes || len(c.Text) > slackFieldMaxBytes {
		return SlackCommand{}, ErrSlackForm
	}
	return c, nil
}
