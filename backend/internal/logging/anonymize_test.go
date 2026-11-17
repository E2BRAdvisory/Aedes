package logging

import (
	"regexp"
	"testing"
)

func TestRedactAnonymizeIP(t *testing.T) {
	tests := []struct {
		name   string
		in     string
		want   string
		wantOK bool
	}{
		{"v4", "203.0.113.77", "203.0.113.0", true},
		{"v4 already network", "203.0.113.0", "203.0.113.0", true},
		{"v4 last octet 255", "203.0.113.255", "203.0.113.0", true},
		{"v4 with port", "203.0.113.77:51234", "203.0.113.0", true},
		{"v4 surrounding space", "  203.0.113.77 ", "203.0.113.0", true},
		{"v4 loopback", "127.0.0.1", "127.0.0.0", true},
		{"v4 zero", "0.0.0.0", "0.0.0.0", true},
		{"v6 full", "2001:db8:aaaa:bbbb:cccc:dddd:eeee:ffff", "2001:db8:aaaa::", true},
		{"v6 compressed", "2001:db8:1:2::9", "2001:db8:1::", true},
		{"v6 short prefix", "2001:db8::1", "2001:db8::", true},
		{"v6 loopback", "::1", "::", true},
		{"v6 unspecified", "::", "::", true},
		{"v6 bracketed", "[2001:db8:1:2::9]", "2001:db8:1::", true},
		{"v6 bracket port", "[2001:db8:1:2::9]:443", "2001:db8:1::", true},
		{"v6 zone", "fe80::1%eth0", "fe80::", true},
		{"v6 zone bracket port", "[fe80::1%en0]:80", "fe80::", true},
		{"v4 mapped", "::ffff:203.0.113.77", "203.0.113.0", true},
		{"v4 mapped hex", "::ffff:cb00:714d", "203.0.113.0", true},
		{"v4 mapped bracket port", "[::ffff:203.0.113.77]:9", "203.0.113.0", true},
		{"v4 mapped zone", "::ffff:203.0.113.77%eth0", "203.0.113.0", true},
		{"empty", "", "", false},
		{"blank", "   ", "", false},
		{"hostname", "example.com", "", false},
		{"hostname port", "example.com:443", "", false},
		{"garbage", "not-an-ip", "", false},
		{"v4 too many octets", "1.2.3.4.5", "", false},
		{"v4 octet overflow", "256.1.1.1", "", false},
		{"v4 short", "1.2.3", "", false},
		{"v4 cidr", "203.0.113.0/24", "", false},
		{"v6 unterminated bracket", "[2001:db8::1", "", false},
		{"only port", ":443", "", false},
		{"nul byte", "203.0.113.1\x00", "", false},
		{"v4 leading zero", "203.000.113.001", "", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, ok := AnonymizeIP(tt.in)
			if ok != tt.wantOK || got != tt.want {
				t.Fatalf("AnonymizeIP(%q) = (%q, %v), want (%q, %v)", tt.in, got, ok, tt.want, tt.wantOK)
			}
		})
	}
}

func TestRedactAnonymizeIPIdempotent(t *testing.T) {
	for _, in := range []string{"203.0.113.77", "2001:db8:1:2::9", "::ffff:10.1.2.3", "fe80::1%eth0"} {
		once, ok := AnonymizeIP(in)
		if !ok {
			t.Fatalf("%q must parse", in)
		}
		twice, ok := AnonymizeIP(once)
		if !ok || twice != once {
			t.Fatalf("AnonymizeIP not idempotent for %q: %q then %q", in, once, twice)
		}
	}
}

func TestRedactHashRoomID(t *testing.T) {
	hexRE := regexp.MustCompile(`^[0-9a-f]{16}$`)
	seen := map[string]string{}
	for _, id := range []string{"", "a", "A", "board-meeting", "board-meeting ", "BOARD-MEETING", "日本語", "x\x00y", "a very long room identifier " + string(make([]byte, 4096))} {
		h := HashRoomID(id)
		if !hexRE.MatchString(h) {
			t.Fatalf("HashRoomID(%q) = %q: want 16 lowercase hex characters", id, h)
		}
		if again := HashRoomID(id); again != h {
			t.Fatalf("not deterministic for %q", id)
		}
		if prev, dup := seen[h]; dup {
			t.Fatalf("collision between %q and %q", prev, id)
		}
		seen[h] = id
	}
	// Known vector: first 8 bytes of SHA-256("abc").
	if got := HashRoomID("abc"); got != "ba7816bf8f01cfea" {
		t.Fatalf("HashRoomID(abc) = %s", got)
	}
}
