package webhook

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// Vector from Slack's documentation, cross-checked with `openssl dgst -sha256 -hmac`.
const (
	t24Secret = "8f742231b10e8888abcd99yyyzzz85a5"
	t24TS     = "1531420618"
	t24Sig    = "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503"
	t24Body   = "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c"
)

func TestSlackSignature(t *testing.T) {
	at := time.Unix(1531420618, 0)
	secret := config.Secret(t24Secret)
	if got := SlackSignature(secret, t24TS, []byte(t24Body)); got != t24Sig {
		t.Fatalf("signature = %s, want %s", got, t24Sig)
	}
	tests := []struct {
		name string
		sec  config.Secret
		ts   string
		sig  string
		body string
		now  time.Time
		ok   bool
	}{
		{"valid", secret, t24TS, t24Sig, t24Body, at, true},
		{"valid at +300s", secret, t24TS, t24Sig, t24Body, at.Add(300 * time.Second), true},
		{"valid at -300s", secret, t24TS, t24Sig, t24Body, at.Add(-300 * time.Second), true},
		{"replayed +301s", secret, t24TS, t24Sig, t24Body, at.Add(301 * time.Second), false},
		{"future -301s", secret, t24TS, t24Sig, t24Body, at.Add(-301 * time.Second), false},
		{"body changed", secret, t24TS, t24Sig, t24Body + "&x=1", at, false},
		{"reserialised body", secret, t24TS, t24Sig, strings.Replace(t24Body, "&text=&", "&", 1), at, false},
		{"wrong secret", config.Secret("other"), t24TS, t24Sig, t24Body, at, false},
		{"unset secret", "", t24TS, t24Sig, t24Body, at, false},
		{"unset secret with empty-key MAC", "", t24TS, SlackSignature("x", t24TS, []byte(t24Body)), t24Body, at, false},
		{"no signature", secret, t24TS, "", t24Body, at, false},
		{"no version prefix", secret, t24TS, strings.TrimPrefix(t24Sig, "v0="), t24Body, at, false},
		{"uppercase hex", secret, t24TS, "v0=" + strings.ToUpper(strings.TrimPrefix(t24Sig, "v0=")), t24Body, at, false},
		{"empty timestamp", secret, "", t24Sig, t24Body, at, false},
		{"signed timestamp", secret, "+1531420618", t24Sig, t24Body, at, false},
		{"timestamp with space", secret, " 1531420618", t24Sig, t24Body, at, false},
		{"overlong timestamp", secret, "15314206180000", t24Sig, t24Body, at, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			err := VerifySlack(tc.sec, tc.ts, tc.sig, []byte(tc.body), tc.now)
			if (err == nil) != tc.ok {
				t.Fatalf("VerifySlack err = %v, want ok=%v", err, tc.ok)
			}
			if err != nil && !errors.Is(err, ErrSlackSignature) {
				t.Fatalf("err = %v, want ErrSlackSignature only", err)
			}
		})
	}
}

func TestSlackParseForm(t *testing.T) {
	c, err := ParseSlackForm([]byte(t24Body))
	if err != nil || c.Command != "/webhook-collect" {
		t.Fatalf("got %+v, %v", c, err)
	}
	for _, bad := range []string{"", "text=hi", "command=%zz", "command=" + strings.Repeat("a", 5000), "command=%ff"} {
		if _, err := ParseSlackForm([]byte(bad)); err == nil {
			t.Errorf("ParseSlackForm(%q) accepted", bad)
		}
	}
}
