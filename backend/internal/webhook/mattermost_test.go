package webhook

import (
	"strings"
	"testing"
)

func TestMattermostParseAndCommand(t *testing.T) {
	tests := []struct {
		name, ct, body string
		want           string
		allowed        bool
		bad            bool
	}{
		{"form aedes", "application/x-www-form-urlencoded", "token=t&command=%2Faedes", "aedes", true, false},
		{"form p2p alias", "application/x-www-form-urlencoded", "token=t&command=%2Fp2p", "p2p", true, false},
		{"json", "application/json; charset=utf-8", `{"token":"t","command":"/AEDES"}`, "aedes", true, false},
		{"command in text", "application/x-www-form-urlencoded", "token=t&text=%2Fp2p+hello", "p2p", true, false},
		{"unknown", "application/x-www-form-urlencoded", "token=t&command=%2Fother", "other", false, false},
		{"empty", "application/x-www-form-urlencoded", "token=t", "", false, false},
		{"bad json", "application/json", `{`, "", false, true},
		{"unsupported type", "text/plain", "token=t", "", false, true},
		{"overlong field", "application/x-www-form-urlencoded", "token=" + strings.Repeat("a", 5000), "", false, true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			c, err := ParseMattermostBody(tc.ct, []byte(tc.body))
			if (err != nil) != tc.bad {
				t.Fatalf("err = %v, want bad=%v", err, tc.bad)
			}
			if tc.bad {
				return
			}
			if c.CommandName() != tc.want || c.CommandAllowed(nil) != tc.allowed {
				t.Fatalf("name=%q allowed=%v", c.CommandName(), c.CommandAllowed(nil))
			}
		})
	}
	c := MattermostCommand{Command: "/meet"}
	if c.CommandAllowed(nil) || !c.CommandAllowed([]string{"meet"}) {
		t.Fatal("configured commands not honoured")
	}
}

func TestMattermostMeetingID(t *testing.T) {
	a, _ := NewMeetingID()
	b, _ := NewMeetingID()
	if a == b || len(a) != 36 || a[14] != '4' {
		t.Fatalf("bad ids %q %q", a, b)
	}
}

func TestMattermostUnfurl(t *testing.T) {
	for ua, want := range map[string]bool{"Mattermost-Bot/1.0": true, "Slackbot-LinkExpanding 1.0": true, "Mozilla/5.0 Firefox": false, "": false} {
		if IsUnfurlBot(ua) != want {
			t.Errorf("IsUnfurlBot(%q) != %v", ua, want)
		}
	}
}
