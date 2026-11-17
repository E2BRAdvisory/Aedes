package middleware

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

// t04Resolve runs RealIP over one request and returns what the handler sees.
func t04Resolve(t *testing.T, trusted []string, remote string, hdr http.Header) (netip.Addr, bool, string) {
	t.Helper()
	mw, err := RealIP(trusted)
	if err != nil {
		t.Fatalf("RealIP(%q): %v", trusted, err)
	}
	var (
		ip     netip.Addr
		ok     bool
		logged string
		called bool
	)
	h := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		ip, ok = ClientIP(r.Context())
		logged = logging.RemoteIP(r.Context())
		if r.RemoteAddr != remote {
			t.Errorf("RealIP must leave RemoteAddr alone: got %q, want %q", r.RemoteAddr, remote)
		}
	}))
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = remote
	for k, vs := range hdr {
		for _, v := range vs {
			req.Header.Add(k, v)
		}
	}
	h.ServeHTTP(httptest.NewRecorder(), req)
	if !called {
		t.Fatal("the next handler was not called")
	}
	return ip, ok, logged
}

func xff(lines ...string) http.Header { return http.Header{"X-Forwarded-For": lines} }
func fwd(lines ...string) http.Header { return http.Header{"Forwarded": lines} }

func TestRealIP(t *testing.T) {
	proxies := []string{"10.0.0.0/8", "192.0.2.77", "fd00::/8"}
	cases := []struct {
		name    string
		trusted []string
		remote  string
		hdr     http.Header
		want    string // "" = no address
	}{
		// Trust boundary.
		{"no proxies: header ignored", nil, "203.0.113.5:4000", xff("1.2.3.4"), "203.0.113.5"},
		{"untrusted peer spoofs XFF", proxies, "203.0.113.5:4000", xff("1.2.3.4"), "203.0.113.5"},
		{"untrusted peer spoofs Forwarded", proxies, "203.0.113.5:4000", fwd("for=1.2.3.4"), "203.0.113.5"},
		{"untrusted peer next to a trusted /32", proxies, "192.0.2.78:4000", xff("1.2.3.4"), "192.0.2.78"},
		{"trusted peer without header", proxies, "10.1.2.3:4000", nil, "10.1.2.3"},
		{"trusted /32 peer", proxies, "192.0.2.77:4000", xff("198.51.100.9"), "198.51.100.9"},
		{"trusted IPv6 CIDR peer", proxies, "[fd12::1]:4000", xff("198.51.100.9"), "198.51.100.9"},

		// Chains with several proxies: read from the right.
		{"single hop", proxies, "10.0.0.1:1", xff("198.51.100.9"), "198.51.100.9"},
		{"client spoofs the left of the chain", proxies, "10.0.0.1:1", xff("1.1.1.1, 198.51.100.9"), "198.51.100.9"},
		{"two proxies", proxies, "10.0.0.1:1", xff("198.51.100.9, 10.0.0.2"), "198.51.100.9"},
		{"spoof plus two proxies", proxies, "10.0.0.1:1", xff("1.1.1.1, 198.51.100.9, 10.0.0.2, 192.0.2.77"), "198.51.100.9"},
		{"an untrusted middle hop stops the walk", proxies, "10.0.0.1:1", xff("1.1.1.1, 203.0.113.50, 198.51.100.9, 10.0.0.2"), "198.51.100.9"},
		{"every hop trusted gives the leftmost", proxies, "10.0.0.1:1", xff("10.0.0.9, 10.0.0.2"), "10.0.0.9"},
		{"spaces and empty items", proxies, "10.0.0.1:1", xff("  198.51.100.9 ,  10.0.0.2 "), "198.51.100.9"},

		// Repeated header lines are one list, in order.
		{"repeated lines", proxies, "10.0.0.1:1", xff("1.1.1.1", "198.51.100.9", "10.0.0.2"), "198.51.100.9"},
		{"repeated lines, client line last is a proxy appending", proxies, "10.0.0.1:1", xff("198.51.100.9, 10.0.0.2", "10.0.0.3"), "198.51.100.9"},
		{"client-supplied line cannot override the proxy's", proxies, "10.0.0.1:1", xff("8.8.8.8", "198.51.100.9"), "198.51.100.9"},

		// Malformed headers.
		{"garbage only", proxies, "10.0.0.1:1", xff("garbage"), "10.0.0.1"},
		{"unknown", proxies, "10.0.0.1:1", xff("unknown"), "10.0.0.1"},
		{"empty header", proxies, "10.0.0.1:1", xff(""), "10.0.0.1"},
		{"commas only", proxies, "10.0.0.1:1", xff(",,"), "10.0.0.1"},
		{"malformed rightmost is not skipped", proxies, "10.0.0.1:1", xff("1.2.3.4, garbage"), "10.0.0.1"},
		{"malformed left of a good hop is ignored", proxies, "10.0.0.1:1", xff("garbage, 198.51.100.9"), "198.51.100.9"},
		{"malformed behind a trusted hop returns that hop", proxies, "10.0.0.1:1", xff("1.2.3.4, garbage, 10.0.0.2"), "10.0.0.2"},
		{"octet overflow", proxies, "10.0.0.1:1", xff("999.1.1.1"), "10.0.0.1"},
		{"CIDR in XFF", proxies, "10.0.0.1:1", xff("198.51.100.0/24"), "10.0.0.1"},
		{"injection attempt", proxies, "10.0.0.1:1", xff("1.2.3.4\"; drop"), "10.0.0.1"},

		// Ports and brackets.
		{"IPv4 with port", proxies, "10.0.0.1:1", xff("198.51.100.9:4711"), "198.51.100.9"},
		{"IPv6 bare", proxies, "10.0.0.1:1", xff("2001:db8::1"), "2001:db8::1"},
		{"IPv6 bracketed", proxies, "10.0.0.1:1", xff("[2001:db8::1]"), "2001:db8::1"},
		{"IPv6 bracketed with port", proxies, "10.0.0.1:1", xff("[2001:db8::1]:443"), "2001:db8::1"},
		{"IPv6 unclosed bracket", proxies, "10.0.0.1:1", xff("[2001:db8::1"), "10.0.0.1"},
		{"IPv6 junk after bracket", proxies, "10.0.0.1:1", xff("[2001:db8::1]x"), "10.0.0.1"},

		// Zone ids and mapped addresses: one key per host.
		{"peer with zone", nil, "[fe80::1%eth0]:5000", nil, "fe80::1"},
		{"peer with numeric zone", nil, "[fe80::1%3]:5000", nil, "fe80::1"},
		{"zone in XFF is dropped", proxies, "10.0.0.1:1", xff("fe80::2%eth1"), "fe80::2"},
		{"zone in bracketed XFF is dropped", proxies, "10.0.0.1:1", xff("[fe80::2%eth1]:80"), "fe80::2"},
		{"zone cannot dodge a trusted prefix", []string{"fe80::/10"}, "[fe80::1%eth0]:5", xff("198.51.100.9"), "198.51.100.9"},
		{"IPv4-mapped peer", nil, "[::ffff:192.0.2.1]:5000", nil, "192.0.2.1"},
		{"IPv4-mapped peer matches an IPv4 proxy", proxies, "[::ffff:10.0.0.1]:5000", xff("198.51.100.9"), "198.51.100.9"},
		{"IPv4-mapped client in XFF", proxies, "10.0.0.1:1", xff("::ffff:198.51.100.9"), "198.51.100.9"},
		{"IPv4-mapped trusted prefix", []string{"::ffff:10.0.0.0/104"}, "10.9.9.9:1", xff("198.51.100.9"), "198.51.100.9"},
		{"bare peer address", nil, "203.0.113.5", nil, "203.0.113.5"},
		{"unix socket peer", proxies, "@", xff("198.51.100.9"), ""},
		{"empty peer", proxies, "", xff("198.51.100.9"), ""},
		{"hostname peer", proxies, "example.com:80", xff("198.51.100.9"), ""},

		// Forwarded (RFC 7239).
		{"Forwarded for", proxies, "10.0.0.1:1", fwd("for=198.51.100.9"), "198.51.100.9"},
		{"Forwarded with parameters", proxies, "10.0.0.1:1", fwd("for=198.51.100.9;proto=https;by=10.0.0.1"), "198.51.100.9"},
		{"Forwarded case-insensitive name", proxies, "10.0.0.1:1", fwd("For=198.51.100.9"), "198.51.100.9"},
		{"Forwarded quoted IPv6 with port", proxies, "10.0.0.1:1", fwd(`for="[2001:db8:cafe::17]:4711"`), "2001:db8:cafe::17"},
		{"Forwarded chain", proxies, "10.0.0.1:1", fwd("for=1.1.1.1, for=198.51.100.9;proto=http, for=10.0.0.2"), "198.51.100.9"},
		{"Forwarded repeated lines", proxies, "10.0.0.1:1", fwd("for=1.1.1.1", "for=198.51.100.9", "for=10.0.0.2"), "198.51.100.9"},
		{"Forwarded unknown", proxies, "10.0.0.1:1", fwd("for=unknown"), "10.0.0.1"},
		{"Forwarded obfuscated", proxies, "10.0.0.1:1", fwd("for=_hidden"), "10.0.0.1"},
		{"Forwarded obfuscated rightmost", proxies, "10.0.0.1:1", fwd("for=1.2.3.4, for=_hidden"), "10.0.0.1"},
		{"Forwarded element without for", proxies, "10.0.0.1:1", fwd("proto=https"), "10.0.0.1"},
		{"Forwarded duplicate for in one element", proxies, "10.0.0.1:1", fwd("for=1.1.1.1;for=2.2.2.2"), "10.0.0.1"},
		{"Forwarded comma inside quotes", proxies, "10.0.0.1:1", fwd(`for="198.51.100.9,10.0.0.2"`), "10.0.0.1"},
		{"Forwarded quoted-pair", proxies, "10.0.0.1:1", fwd(`for="198.51.100.\9"`), "198.51.100.9"},
		{"Forwarded empty", proxies, "10.0.0.1:1", fwd(""), "10.0.0.1"},
		{"Forwarded from an untrusted peer", proxies, "203.0.113.5:1", fwd("for=1.2.3.4"), "203.0.113.5"},
		{"XFF wins over Forwarded", proxies, "10.0.0.1:1", http.Header{"X-Forwarded-For": {"198.51.100.9"}, "Forwarded": {"for=1.2.3.4"}}, "198.51.100.9"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ip, ok, logged := t04Resolve(t, tc.trusted, tc.remote, tc.hdr)
			if tc.want == "" {
				if ok || logged != "" {
					t.Fatalf("got ip=%v ok=%v logged=%q, want no address", ip, ok, logged)
				}
				return
			}
			if !ok || ip.String() != tc.want {
				t.Fatalf("ClientIP = %v (ok=%v), want %s", ip, ok, tc.want)
			}
			if logged != tc.want {
				t.Fatalf("logging.RemoteIP = %q, want %q", logged, tc.want)
			}
			if ip.Zone() != "" || ip.Is4In6() {
				t.Fatalf("address %v must be zone-less and unmapped", ip)
			}
		})
	}
}

func TestRealIPSpoofingFromUntrustedClientIsHarmless(t *testing.T) {
	// The attack that the trust list exists for: a client sends every forwarding
	// header it knows, hoping to be seen as someone else (an allow-listed IP,
	// another rate-limit bucket).
	hdr := http.Header{
		"X-Forwarded-For": {"127.0.0.1, 10.0.0.1"},
		"Forwarded":       {"for=127.0.0.1"},
		"X-Real-Ip":       {"127.0.0.1"},
	}
	ip, ok, logged := t04Resolve(t, []string{"10.0.0.0/8"}, "203.0.113.5:4000", hdr)
	if !ok || ip.String() != "203.0.113.5" || logged != "203.0.113.5" {
		t.Fatalf("got %v (%q), want the TCP peer 203.0.113.5", ip, logged)
	}
}

func TestRealIPChainLengthIsBounded(t *testing.T) {
	// 10 000 trusted hops: the walk is bounded, the answer is still a hop of the chain.
	hops := strings.Repeat("10.0.0.2, ", 10000) + "10.0.0.3"
	ip, ok, _ := t04Resolve(t, []string{"10.0.0.0/8"}, "10.0.0.1:1", xff(hops))
	if !ok || !strings.HasPrefix(ip.String(), "10.0.0.") {
		t.Fatalf("got %v", ip)
	}
}

func TestRealIPRejectsInvalidTrustedProxies(t *testing.T) {
	for _, bad := range []string{"", "not-an-ip", "10.0.0.0/33", "10.0.0.1:80", "::ffff:10.0.0.0/64", "10.0.0.0/8/9"} {
		if _, err := RealIP([]string{"192.0.2.1", bad}); err == nil {
			t.Errorf("RealIP accepted the invalid entry %q", bad)
		}
	}
	if _, err := RealIP([]string{" 10.0.0.0/8 ", "2001:db8::/32", "192.0.2.1", "fe80::1"}); err != nil {
		t.Fatalf("valid entries rejected: %v", err)
	}
}

func TestRealIPWithoutMiddlewareHasNoAddress(t *testing.T) {
	if _, ok := ClientIP(httptest.NewRequest(http.MethodGet, "/", nil).Context()); ok {
		t.Fatal("ClientIP must report ok=false when RealIP did not run")
	}
}

func FuzzRealIP(f *testing.F) {
	for _, s := range []string{"", "1.2.3.4", "1.2.3.4, 10.0.0.2", "[::1]:80", `for="[::1]`, "fe80::1%x", ",,,", "\x00\xff", `"\`} {
		f.Add(s, "[fe80::1%eth0]:1")
		f.Add(s, "10.0.0.1:1")
	}
	set, err := parseProxies([]string{"10.0.0.0/8", "fe80::/10"})
	if err != nil {
		f.Fatal(err)
	}
	f.Fuzz(func(t *testing.T, header, remote string) {
		for _, h := range []http.Header{xff(header), fwd(header)} {
			ip, ok := set.resolve(remote, h)
			if ok && (!ip.IsValid() || ip.Zone() != "" || ip.Is4In6()) {
				t.Fatalf("resolve(%q, %q) = %v: not a normalised address", remote, header, ip)
			}
		}
	})
}

func TestRealIPDegradedResolution(t *testing.T) {
	proxies := []string{"10.0.0.0/8"}
	cases := []struct {
		name   string
		remote string
		hdr    http.Header
		want   bool
	}{
		{"client resolved", "10.0.0.1:1", xff("198.51.100.9"), false},
		{"direct untrusted peer", "203.0.113.5:1", nil, false},
		{"untrusted peer with spoofed header", "203.0.113.5:1", xff("10.0.0.7"), false},
		{"trusted peer, no header", "10.0.0.1:1", nil, true},
		{"malformed XFF", "10.0.0.1:1", xff("garbage"), true},
		{"malformed Forwarded", "10.0.0.1:1", fwd("for=_hidden"), true},
		{"all hops trusted", "10.0.0.1:1", xff("10.0.0.9, 10.0.0.2"), true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mw, _ := RealIP(proxies)
			var got bool
			req := httptest.NewRequest("GET", "/", nil)
			req.RemoteAddr = tc.remote
			for k, vs := range tc.hdr {
				for _, v := range vs {
					req.Header.Add(k, v)
				}
			}
			mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { got = ClientIPDegraded(r.Context()) })).
				ServeHTTP(httptest.NewRecorder(), req)
			if got != tc.want {
				t.Fatalf("ClientIPDegraded = %v, want %v", got, tc.want)
			}
		})
	}
	if ClientIPDegraded(httptest.NewRequest("GET", "/", nil).Context()) {
		t.Fatal("false without RealIP")
	}
}

func TestWriteErrorLegacyMirrorOnLegacyRoutes(t *testing.T) {
	for path, legacy := range map[string]bool{
		"/api/v1/stats": true, "/api/v1/token": true, "/api/v1/meetings": true, "/api/v1/meeting": true,
		"/api/v1/join": true, "/api/v1/activeRooms": true, "/api/v1/ai/chat": false, "/api/v1/meeting/x": false, "/join": false,
	} {
		rec := httptest.NewRecorder()
		WriteError(rec, httptest.NewRequest("GET", path, nil), 429, "rate.limited", "Slow down.")
		var m map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &m)
		if (m["error"] == "Slow down.") != legacy || (!legacy && m["error"] != nil) {
			t.Errorf("%s: body %v, legacy=%v", path, m, legacy)
		}
	}
}
