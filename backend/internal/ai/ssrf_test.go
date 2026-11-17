package ai

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// t05aiResolver is a scripted resolver: each lookup of a host pops the next answer (the last
// one repeats).
type t05aiResolver struct {
	mu      sync.Mutex
	answers map[string][][]netip.Addr
	calls   map[string]int
}

func newT05aiResolver(answers map[string][][]netip.Addr) *t05aiResolver {
	return &t05aiResolver{answers: answers, calls: map[string]int{}}
}

func (r *t05aiResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	seq, ok := r.answers[host]
	if !ok {
		return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
	}
	i := r.calls[host]
	r.calls[host]++
	if i >= len(seq) {
		i = len(seq) - 1
	}
	return seq[i], nil
}

func (r *t05aiResolver) count(host string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.calls[host]
}

func t05aiAddrs(s ...string) []netip.Addr {
	var out []netip.Addr
	for _, x := range s {
		out = append(out, netip.MustParseAddr(x))
	}
	return out
}

func t05aiPolicy(t *testing.T, c config.BYOKConfig) *URLPolicy {
	t.Helper()
	p, err := NewURLPolicy(c)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestSSRFDeniedAddr(t *testing.T) {
	denied := []string{
		"127.0.0.1", "127.255.255.254", "10.0.0.1", "172.16.5.4", "172.31.255.255", "192.168.1.1",
		"100.64.0.1", "100.127.255.255", "169.254.169.254", "169.254.0.1", "0.0.0.0", "0.1.2.3",
		"255.255.255.255", "224.0.0.1", "239.255.255.250", "240.0.0.1", "192.0.0.8", "192.0.2.1",
		"198.18.0.1", "198.51.100.7", "203.0.113.9", "100.100.100.200",
		"::", "::1", "fe80::1", "fd00:ec2::254", "fc00::1", "ff02::1", "2001:db8::1", "100::1",
		"::ffff:127.0.0.1", "::ffff:a00:1", "::ffff:169.254.169.254", "::ffff:c0a8:101",
		"64:ff9b::a00:1", "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b:1::a00:1", "64:ff9b:1::808:808",
		"::127.0.0.1", "::8.8.8.8", "fec0::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "2001::1",
		"fe80::5efe:10.0.0.1", "2001:db9::200:5efe:a00:1", "2606:4700::5efe:a00:1", "2606:4700::200:5efe:7f00:1",
		"2002:a00:1::", "2002:7f00:1::", "2002:c0a8:101::1", "fe80::1%eth0",
	}
	allowed := []string{
		"93.184.215.14", "8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "100.63.255.255", "100.128.0.1",
		"169.253.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8",
		"64:ff9b::808:808", "2002:808:808::", "2606:4700::5efe:808:808", "2001:4860::1",
	}
	for _, s := range denied {
		a, err := netip.ParseAddr(s)
		if err != nil {
			t.Fatalf("%s: %v", s, err)
		}
		if !IsDeniedAddr(a) {
			t.Errorf("%s must be denied", s)
		}
	}
	for _, s := range allowed {
		if IsDeniedAddr(netip.MustParseAddr(s)) {
			t.Errorf("%s must be allowed", s)
		}
	}
	if !IsDeniedAddr(netip.Addr{}) {
		t.Error("the zero address must be denied")
	}
}

func TestSSRFURLPolicy(t *testing.T) {
	base := config.BYOKConfig{}
	httpOK := config.BYOKConfig{AllowHTTP: true}
	long := "https://example.com/" + strings.Repeat("a", 600)
	cases := []struct {
		name   string
		cfg    config.BYOKConfig
		in     string
		want   string // normalized URL when accepted
		reason string // rejection reason otherwise
	}{
		{"https ok", base, "https://api.groq.com/openai/v1", "https://api.groq.com/openai/v1", ""},
		{"uppercase host", base, "https://API.OpenAI.com/v1", "https://api.openai.com/v1", ""},
		{"trailing dot", base, "https://API.OpenAI.com./v1", "https://api.openai.com/v1", ""},
		{"default port dropped", base, "https://api.example.com:443/v1/", "https://api.example.com/v1", ""},
		{"query refused", base, "https://x.openai.azure.com/openai?api-version=1", "", RejectMalformed},
		{"empty query refused", base, "https://x.example/v1?", "", RejectMalformed},
		{"fullwidth backslash", base, "https://＼", "", RejectMalformed},
		{"fullwidth slash in host", base, "https://evil.com／.example.com/v1", "", RejectMalformed},
		{"fullwidth colon", base, "https://a.com：6379/v1", "", RejectMalformed},
		{"fullwidth at", base, "https://x＠evil.com/", "", RejectMalformed},
		{"fullwidth localhost slash", base, "https://ｌｏｃａｌｈｏｓｔ／", "", RejectMalformed},
		{"leading hyphen label", base, "https://-a.example/v1", "", RejectMalformed},
		{"trailing hyphen label", base, "https://a-.example/v1", "", RejectMalformed},
		{"label over 63", base, "https://" + strings.Repeat("a", 64) + ".example/v1", "", RejectMalformed},
		{"underscore label", base, "https://a_b.example/v1", "", RejectMalformed},
		{"idn to punycode", base, "https://bücher.example/v1", "https://xn--bcher-kva.example/v1", ""},
		{"public ip literal", base, "https://93.184.215.14/v1", "https://93.184.215.14/v1", ""},
		{"http refused", base, "http://api.example.com/v1", "", RejectScheme},
		{"http allowed", httpOK, "http://api.example.com/v1", "http://api.example.com/v1", ""},
		{"ftp", base, "ftp://api.example.com/v1", "", RejectScheme},
		{"javascript", base, "javascript:alert(1)", "", RejectMalformed},
		{"relative", base, "/v1", "", RejectMalformed},
		{"no scheme", base, "api.example.com/v1", "", RejectMalformed},
		{"userinfo", base, "https://user:pw@api.example.com/v1", "", RejectUserinfo},
		{"userinfo only name", base, "https://user@api.example.com/v1", "", RejectUserinfo},
		{"fragment", base, "https://api.example.com/v1#x", "", RejectMalformed},
		{"port 8443", base, "https://api.example.com:8443/v1", "", RejectPort},
		{"port 80 without allow_http", base, "https://api.example.com:80/v1", "", RejectPort},
		{"port zero", base, "https://api.example.com:0/v1", "", RejectPort},
		{"port too big", base, "https://api.example.com:99999/v1", "", RejectPort},
		{"allowed extra port", config.BYOKConfig{AllowedPorts: []int{443, 8443}}, "https://api.example.com:8443/v1", "https://api.example.com:8443/v1", ""},
		{"loopback v4", base, "https://127.0.0.1/v1", "", RejectIPLiteral},
		{"short loopback", base, "https://127.1/v1", "", RejectIPLiteral},
		{"hex ip", base, "https://0x7f000001/v1", "", RejectIPLiteral},
		{"hex dotted ip", base, "https://0x7f.1/v1", "", RejectIPLiteral},
		{"decimal ip", base, "https://2130706433/v1", "", RejectIPLiteral},
		{"octal ip", base, "https://0177.0.0.1/v1", "", RejectIPLiteral},
		{"leading zeros ip", base, "https://010.0.0.1/v1", "", RejectIPLiteral},
		{"mapped", base, "https://[::ffff:127.0.0.1]/v1", "", RejectIPLiteral},
		{"mapped hex", base, "https://[::ffff:a00:1]/v1", "", RejectIPLiteral},
		{"nat64", base, "https://[64:ff9b::a00:1]/v1", "", RejectIPLiteral},
		{"6to4", base, "https://[2002:a00:1::]/v1", "", RejectIPLiteral},
		{"loopback v6", base, "https://[::1]/v1", "", RejectIPLiteral},
		{"zone id", base, "https://[fe80::1%25eth0]/v1", "", RejectIPLiteral},
		{"ula", base, "https://[fd00:ec2::254]/v1", "", RejectIPLiteral},
		{"metadata", base, "https://169.254.169.254/latest/meta-data", "", RejectIPLiteral},
		{"private", base, "https://10.0.0.1/v1", "", RejectIPLiteral},
		{"cgnat", base, "https://100.64.0.1/v1", "", RejectIPLiteral},
		{"unspecified", base, "https://0.0.0.0/v1", "", RejectIPLiteral},
		{"double dot host", base, "https://api..example.com/v1", "", RejectMalformed},
		{"double trailing dot", base, "https://api.example.com../v1", "", RejectMalformed},
		{"numeric tld", base, "https://example.123/v1", "", RejectIPLiteral},
		{"dot segments", base, "https://api.example.com/v1/../admin", "", RejectMalformed},
		{"backslash", base, "https://api.example.com\\@evil.test/v1", "", RejectMalformed},
		{"space", base, "https://api.example.com/a b", "", RejectMalformed},
		{"control", base, "https://api.example.com/\x00", "", RejectMalformed},
		{"empty", base, "", "", RejectMalformed},
		{"path too long", base, long, "", RejectTooLong},
		{"url too long", base, "https://example.com/?" + strings.Repeat("a", 2100), "", RejectTooLong},
		{"private literal with deny off", config.BYOKConfig{DenyPrivateNetworks: new(false)}, "https://10.0.0.1/v1", "https://10.0.0.1/v1", ""},
		{"unspecified with deny off", config.BYOKConfig{DenyPrivateNetworks: new(false)}, "https://0.0.0.0/v1", "", RejectIPLiteral},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			u, err := t05aiPolicy(t, tc.cfg).Check(tc.in)
			if tc.reason == "" {
				if err != nil {
					t.Fatalf("rejected: %v", err)
				}
				if u.String() != tc.want {
					t.Fatalf("got %q want %q", u.String(), tc.want)
				}
				return
			}
			if err == nil {
				t.Fatalf("accepted as %q", u)
			}
			if !errors.Is(err, ErrURLRejected) || RejectionReason(err) != tc.reason {
				t.Fatalf("err = %v, reason %q, want %q", err, RejectionReason(err), tc.reason)
			}
			if strings.Contains(err.Error(), "127.") || strings.Contains(err.Error(), "example") {
				t.Fatalf("the error echoes the input: %v", err)
			}
		})
	}
}

func TestSSRFPatterns(t *testing.T) {
	cfg := config.BYOKConfig{AllowedBaseURLPatterns: []string{
		"https://api.openai.com/v1",
		"https://*.groq.com/openai/v1",
		"https://llm.corp.example/**",
		"https://other.example:8443/api",
	}, AllowedPorts: []int{443, 8443}}
	p := t05aiPolicy(t, cfg)
	ok := []string{
		"https://api.openai.com/v1", "https://API.OpenAI.com./v1", "https://api.openai.com/v1/",
		"https://api.groq.com/openai/v1", "https://llm.corp.example", "https://llm.corp.example/a/b/c",
		"https://other.example:8443/api",
	}
	bad := []string{
		"https://api.openai.com/v2", "https://api.openai.com/v1/extra", "https://evil.com/v1",
		"https://a.b.groq.com/openai/v1", "https://groq.com/openai/v1", "https://api.groq.com.evil.test/openai/v1",
		"https://llm.corp.example.evil.test/x", "https://llm.corp.examplex/a", "https://other.example/api",
	}
	for _, s := range ok {
		if _, err := p.Check(s); err != nil {
			t.Errorf("%s rejected: %v", s, err)
		}
	}
	for _, s := range bad {
		_, err := p.Check(s)
		if err == nil {
			t.Errorf("%s accepted", s)
		}
	}
	if _, err := p.Check("https://evil.com/v1"); RejectionReason(err) != RejectPattern {
		t.Errorf("reason = %q", RejectionReason(err))
	}
	for _, s := range []string{"ftp://x", "api.openai.com", "https://*a.com/v1", "https://a.com/v*", "https:///v1"} {
		if _, err := NewURLPolicy(config.BYOKConfig{AllowedBaseURLPatterns: []string{s}}); err == nil {
			t.Errorf("pattern %q accepted", s)
		}
	}
	if _, err := NewURLPolicy(config.BYOKConfig{AllowedBaseURLPatterns: []string{"http://x.example/v1"}}); err == nil {
		t.Error("an http pattern without allow_http must be refused")
	}
}

func TestSSRFControlChecksSocketAddress(t *testing.T) {
	g := NewGuard(nil, nil)
	cases := []struct {
		network, addr string
		ok            bool
	}{
		{"tcp4", "93.184.215.14:443", true},
		{"tcp6", "[2606:4700:4700::1111]:443", true},
		{"tcp4", "127.0.0.1:443", false},
		{"tcp4", "169.254.169.254:80", false},
		{"tcp6", "[::ffff:10.0.0.1]:443", false},
		{"tcp6", "[64:ff9b::a00:1]:443", false},
		{"udp4", "93.184.215.14:443", false},
		{"tcp4", "not-an-address", false},
	}
	for _, tc := range cases {
		err := g.control(context.Background(), tc.network, tc.addr, nil)
		if (err == nil) != tc.ok {
			t.Errorf("%s %s: err = %v", tc.network, tc.addr, err)
		}
		if err != nil && !errors.Is(err, ErrURLRejected) {
			t.Errorf("%s %s: %v does not match ErrURLRejected", tc.network, tc.addr, err)
		}
	}
}

// TestSSRFRealDialerRefusesLoopback: with the real net.Dialer (no seams) a connection to a
// live loopback listener is refused before it is made.
func TestSSRFRealDialerRefusesLoopback(t *testing.T) {
	var accepted atomic.Int32
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			accepted.Add(1)
			_ = c.Close()
		}
	}()
	g := NewGuard(nil, newT05aiResolver(map[string][][]netip.Addr{"sneaky.test": {t05aiAddrs("127.0.0.1")}}))
	for _, addr := range []string{ln.Addr().String(), "sneaky.test:" + strings.Split(ln.Addr().String(), ":")[1]} {
		c, err := g.DialContext(context.Background(), "tcp", addr)
		if err == nil {
			_ = c.Close()
			t.Fatalf("%s: connected", addr)
		}
		if !errors.Is(err, ErrURLRejected) || RejectionReason(err) != RejectPrivateAddress {
			t.Fatalf("%s: err = %v", addr, err)
		}
	}
	time.Sleep(50 * time.Millisecond)
	if accepted.Load() != 0 {
		t.Fatal("the listener saw a connection")
	}
}

func TestSSRFDNSRebindingAndMultipleAnswers(t *testing.T) {
	t.Run("rebinding: the vetted IP is the one dialed, never a second resolution", func(t *testing.T) {
		res := newT05aiResolver(map[string][][]netip.Addr{"rebind.test": {t05aiAddrs("93.184.215.14"), t05aiAddrs("10.0.0.5")}})
		g := NewGuard(nil, res)
		var dialed []string
		g.dial = func(_ context.Context, _, addr string) (net.Conn, error) {
			dialed = append(dialed, addr)
			c, _ := net.Pipe()
			return c, nil
		}
		c, err := g.DialContext(context.Background(), "tcp", "rebind.test:443")
		if err != nil {
			t.Fatal(err)
		}
		_ = c.Close()
		if len(dialed) != 1 || dialed[0] != "93.184.215.14:443" {
			t.Fatalf("dialed %v", dialed)
		}
		if res.count("rebind.test") != 1 {
			t.Fatalf("resolved %d times", res.count("rebind.test"))
		}
		// A later connection resolves again and now meets the private address.
		if _, err := g.DialContext(context.Background(), "tcp", "rebind.test:443"); !errors.Is(err, ErrURLRejected) {
			t.Fatalf("second dial: %v", err)
		}
		if len(dialed) != 1 {
			t.Fatalf("dialed after rebinding: %v", dialed)
		}
	})
	t.Run("one private answer among public ones refuses the name", func(t *testing.T) {
		res := newT05aiResolver(map[string][][]netip.Addr{"multi.test": {t05aiAddrs("93.184.215.14", "169.254.169.254")}})
		g := NewGuard(nil, res)
		g.dial = func(context.Context, string, string) (net.Conn, error) {
			t.Fatal("dialed")
			return nil, nil
		}
		if _, err := g.DialContext(context.Background(), "tcp", "multi.test:443"); RejectionReason(err) != RejectPrivateAddress {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("dns failure is not a policy rejection", func(t *testing.T) {
		g := NewGuard(nil, newT05aiResolver(nil))
		_, err := g.DialContext(context.Background(), "tcp", "nx.test:443")
		var dnsErr *net.DNSError
		if err == nil || errors.Is(err, ErrURLRejected) || !errors.As(err, &dnsErr) {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("deny_private_networks false admits private but never unspecified or multicast", func(t *testing.T) {
		res := newT05aiResolver(map[string][][]netip.Addr{"lan.test": {t05aiAddrs("10.0.0.5")}, "any.test": {t05aiAddrs("0.0.0.0")}, "mc.test": {t05aiAddrs("224.0.0.1")}})
		g := NewGuard(func() bool { return false }, res)
		g.dial = func(context.Context, string, string) (net.Conn, error) {
			c, _ := net.Pipe()
			return c, nil
		}
		if c, err := g.DialContext(context.Background(), "tcp", "lan.test:443"); err != nil {
			t.Fatal(err)
		} else {
			_ = c.Close()
		}
		for _, h := range []string{"any.test:443", "mc.test:443"} {
			if _, err := g.DialContext(context.Background(), "tcp", h); !errors.Is(err, ErrURLRejected) {
				t.Errorf("%s: %v", h, err)
			}
		}
	})
}

// t05aiUpstream is an httptest server standing in for the user's endpoint; the guard's dial
// seam routes the connection there while the guard sees the (public) address of a fake name.
func t05aiGuardedClient(t *testing.T, cfg config.BYOKConfig, res Resolver, h http.Handler, base string) (*Client, *BYOK, *[]string) {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	b := NewBYOK(func() config.BYOKConfig { return cfg }, WithBYOKResolver(res), WithBYOKTimeout(5*time.Second))
	var dialed []string
	var mu sync.Mutex
	b.guard.dial = func(ctx context.Context, network, addr string) (net.Conn, error) {
		mu.Lock()
		dialed = append(dialed, addr)
		mu.Unlock()
		var d net.Dialer
		return d.DialContext(ctx, "tcp", srv.Listener.Addr().String())
	}
	t.Cleanup(b.Close)
	u, err := b.mustCheck(base)
	if err != nil {
		t.Fatal(err)
	}
	c, err := b.NewClient(&BYOKCredentials{BaseURL: u, Key: "k-secret"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c, b, &dialed
}

func (b *BYOK) mustCheck(raw string) (*url.URL, error) {
	p, err := NewURLPolicy(b.src())
	if err != nil {
		return nil, err
	}
	return p.Check(raw)
}

func TestSSRFRedirects(t *testing.T) {
	cfg := config.BYOKConfig{AllowHTTP: true}
	res := newT05aiResolver(map[string][][]netip.Addr{
		"llm.test":      {t05aiAddrs("93.184.215.14")},
		"other.test":    {t05aiAddrs("93.184.215.15")},
		"internal.test": {t05aiAddrs("10.1.2.3")},
	})
	for _, status := range []int{301, 302, 307, 308} {
		for _, loc := range []string{"http://other.test/v1/models", "http://127.0.0.1/v1/models", "http://internal.test/x"} {
			t.Run(http.StatusText(status)+"/"+loc, func(t *testing.T) {
				var hits atomic.Int32
				c, _, dialed := t05aiGuardedClient(t, cfg, res, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					hits.Add(1)
					http.Redirect(w, r, loc, status)
				}), "http://llm.test/v1")
				_, err := c.Models(context.Background())
				var ue *UpstreamError
				if !errors.As(err, &ue) || ue.Code != protocol.CodeAIUpstreamRedirect {
					t.Fatalf("err = %v, want ai.upstream_redirect", err)
				}
				if hits.Load() != 1 || len(*dialed) != 1 {
					t.Fatalf("upstream hits %d, dials %v: a redirect was followed", hits.Load(), *dialed)
				}
			})
		}
	}
	t.Run("the second server gets no request, credential or body", func(t *testing.T) {
		var got atomic.Int32
		target := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { got.Add(1) }))
		defer target.Close()
		c, _, _ := t05aiGuardedClient(t, cfg, res, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
		}), "http://llm.test/v1")
		_, err := c.Chat(context.Background(), ChatRequest{Params: GenParams{Model: "m"}, Messages: []Message{{Role: "user", Content: "hi"}}})
		var ue *UpstreamError
		if !errors.As(err, &ue) || ue.Code != protocol.CodeAIUpstreamRedirect {
			t.Fatalf("err = %v", err)
		}
		if got.Load() != 0 {
			t.Fatalf("the redirect target received %d requests", got.Load())
		}
	})
}

func TestSSRFDialRejectionBecomesBYOKURLRejected(t *testing.T) {
	res := newT05aiResolver(map[string][][]netip.Addr{"llm.test": {t05aiAddrs("10.0.0.9")}})
	c, _, _ := t05aiGuardedClient(t, config.BYOKConfig{AllowHTTP: true}, res, http.NotFoundHandler(), "http://llm.test/v1")
	_, err := c.Models(context.Background())
	var ue *UpstreamError
	if !errors.As(err, &ue) || ue.Code != protocol.CodeAIBYOKURLRejected {
		t.Fatalf("err = %v", err)
	}
	if strings.Contains(err.Error(), "10.0.0.9") {
		t.Fatalf("the resolved address is echoed: %v", err)
	}
}

func TestSSRFEnvProxyIgnored(t *testing.T) {
	var proxied atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { proxied.Add(1) }))
	defer proxy.Close()
	t.Setenv("HTTP_PROXY", proxy.URL)
	t.Setenv("HTTPS_PROXY", proxy.URL)
	t.Setenv("http_proxy", proxy.URL)
	t.Setenv("https_proxy", proxy.URL)
	t.Setenv("NO_PROXY", "")
	g := NewGuard(nil, newT05aiResolver(map[string][][]netip.Addr{"llm.test": {t05aiAddrs("93.184.215.14")}}))
	tr := g.Transport(time.Second)
	if tr.Proxy != nil {
		t.Fatal("the BYOK transport has a proxy function")
	}
	var direct atomic.Int32
	g.dial = func(context.Context, string, string) (net.Conn, error) {
		direct.Add(1)
		return nil, errors.New("stop")
	}
	req, _ := http.NewRequest(http.MethodGet, "http://llm.test/v1/models", nil)
	if resp, err := tr.RoundTrip(req); err == nil {
		_ = resp.Body.Close()
	}
	if direct.Load() != 1 || proxied.Load() != 0 {
		t.Fatalf("direct=%d proxied=%d", direct.Load(), proxied.Load())
	}
}

func FuzzSSRFURLPolicy(f *testing.F) {
	for _, s := range []string{
		"https://api.groq.com/openai/v1", "https://127.1", "https://0x7f.1/", "https://[::ffff:7f00:1]/", "https://a@b/",
		"https://2130706433", "https://[64:ff9b::a00:1]", "https://＼", "https://evil.com／.example.com/v1", "https://a.com：6379/v1", "https://x＠evil.com/", "https://ｌｏｃａｌｈｏｓｔ／", "https://[64:ff9b:1::a00:1]", "https://[::127.0.0.1]", "https://ex%61mple.com/", "https://１２７.０.０.１/", "https://x.example./v1",
	} {
		f.Add(s)
	}
	p, err := NewURLPolicy(config.BYOKConfig{})
	if err != nil {
		f.Fatal(err)
	}
	f.Fuzz(func(t *testing.T, in string) {
		u, err := p.Check(in)
		if err != nil {
			if !errors.Is(err, ErrURLRejected) {
				t.Fatalf("non-policy error %v", err)
			}
			return
		}
		if u.Scheme != "https" || u.User != nil || u.Fragment != "" || strings.HasSuffix(u.Hostname(), ".") {
			t.Fatalf("accepted a bad URL %q", u)
		}
		if a, err := netip.ParseAddr(u.Hostname()); err == nil && IsDeniedAddr(a) {
			t.Fatalf("accepted denied literal %q", u)
		}
		if _, err := p.Check(u.String()); err != nil {
			t.Fatalf("normalized URL %q is not stable: %v", u, err)
		}
	})
}
