package logging

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// ---- fixtures ---------------------------------------------------------------

// moreTokenResp is the shape of the connect-token DTO and of breakout.move.
type moreTokenResp struct {
	Ticket    string `json:"ticket"`
	ExpiresAt int64  `json:"expiresAt"`
	URL       string `json:"url"`
}

type morePanicErr struct{ inner error }

func (e morePanicErr) Error() string { return "wrap: " + e.inner.Error() } // nil inner: panics

type morePanicStringer struct{}

func (morePanicStringer) String() string { panic("boom " + canary) }

type morePanicJSON struct{}

func (morePanicJSON) MarshalJSON() ([]byte, error) { panic("boom " + canary) }

type morePanicText struct{}

func (morePanicText) MarshalText() ([]byte, error) { panic("boom " + canary) }

type moreNode struct {
	Name string
	Kids []*moreNode
}

type moreClient struct {
	RemoteAddr string
	RoomID     string `json:"roomId"`
	Name       string
}

// ---- point 1: the connect ticket (R1) in every shape ------------------------

func TestRedactCanaryConnectTicket(t *testing.T) {
	req, _ := http.NewRequest(http.MethodGet, "http://h/ws?t="+canary, nil)
	req.Form = url.Values{"t": {canary}, "ct": {canary}}
	runCanary(t, []canaryCase{
		{"url.Values t", func(l *slog.Logger) { l.Info("m", "q", url.Values{"t": {canary}}) }},
		{"url.Values ct", func(l *slog.Logger) { l.Info("m", "q", url.Values{"ct": {canary}, "x": {"1"}}) }},
		{"map t", func(l *slog.Logger) { l.Info("m", "q", map[string]string{"t": canary}) }},
		{"*http.Request with Form", func(l *slog.Logger) { l.Info("m", "req", req) }},
		{"http.Request URL query", func(l *slog.Logger) { l.Info("m", "u", req.URL) }},
		{"key ticket", func(l *slog.Logger) { l.Info("m", slog.String("ticket", canary)) }},
		{"key connect_ticket", func(l *slog.Logger) { l.Info("m", "connect_ticket", canary) }},
		{"struct Ticket", func(l *slog.Logger) { l.Info("m", "resp", moreTokenResp{Ticket: canary}) }},
		{"struct *Ticket", func(l *slog.Logger) { l.Info("m", "resp", &moreTokenResp{Ticket: canary}) }},
		{"error %q", func(l *slog.Logger) { l.Info("m", "err", fmt.Errorf("ticket %q not found", canary)) }},
		{"error ticket=", func(l *slog.Logger) { l.Info("m", "err", fmt.Errorf("ticket=%s expired", canary)) }},
		{"message t= after space", func(l *slog.Logger) { l.Info("bad query t=" + canary) }},
		{"value t= after space", func(l *slog.Logger) { l.Info("m", "msg", "bad query t="+canary+" end") }},
		{"value ct= after space", func(l *slog.Logger) { l.Info("m", "msg", "bad query ct="+canary) }},
		{"value ticket kv", func(l *slog.Logger) { l.Info("m", "msg", "ticket="+canary) }},
		{"value ticket colon", func(l *slog.Logger) { l.Info("m", "msg", "ticket: "+canary) }},
		{"value ticket quoted", func(l *slog.Logger) { l.Info("m", "msg", `ticket "`+canary+`" unknown`) }},
		{"value token quoted single", func(l *slog.Logger) { l.Info("m", "msg", "invalid token '"+canary+"'") }},
		{"value in parentheses", func(l *slog.Logger) { l.Info("m", "msg", "GET /ws (t="+canary+")") }},
	})
}

// ---- point 2: panics in methods of logged values ----------------------------

func TestRedactMethodPanicsAreContained(t *testing.T) {
	cases := []struct {
		name string
		log  func(l *slog.Logger)
	}{
		{"error under plain key", func(l *slog.Logger) { l.Info("m", "err", morePanicErr{}) }},
		{"error as only attr in group", func(l *slog.Logger) { l.Info("m", slog.Group("g", slog.Any("err", morePanicErr{}))) }},
		{"error in []any", func(l *slog.Logger) { l.Info("m", "errs", []any{morePanicErr{}}) }},
		{"error in map", func(l *slog.Logger) { l.Info("m", "errs", map[string]error{"e": morePanicErr{}}) }},
		{"error via With", func(l *slog.Logger) { l.With("err", morePanicErr{}).Info("m") }},
		{"stringer under plain key", func(l *slog.Logger) { l.Info("m", "v", morePanicStringer{}) }},
		{"stringer under room_id", func(l *slog.Logger) { l.Info("m", "room_id", morePanicStringer{}) }},
		{"stringer under roomId", func(l *slog.Logger) { l.Info("m", "roomId", morePanicStringer{}) }},
		{"stringer under remote_ip", func(l *slog.Logger) { l.Info("m", "remote_ip", morePanicStringer{}) }},
		{"stringer in struct", func(l *slog.Logger) { l.Info("m", "v", struct{ S morePanicStringer }{}) }},
		{"stringer as map key", func(l *slog.Logger) { l.Info("m", "v", map[morePanicStringer]int{{}: 1}) }},
		{"MarshalJSON", func(l *slog.Logger) { l.Info("m", "v", morePanicJSON{}) }},
		{"MarshalText", func(l *slog.Logger) { l.Info("m", "v", morePanicText{}) }},
		{"LogValue", func(l *slog.Logger) { l.Info("m", "v", redactPanicValuer{}) }},
		{"nil pointer error", func(l *slog.Logger) {
			var p *redactErr
			l.Info("m", "err", p)
		}},
	}
	for _, v := range redactVariants() {
		t.Run(v.name, func(t *testing.T) {
			for _, tc := range cases {
				t.Run(tc.name, func(t *testing.T) {
					var out string
					func() {
						defer func() {
							if r := recover(); r != nil {
								t.Fatalf("panic reached the caller: %v", r)
							}
						}()
						out = capture(t, v.cfg, tc.log)
					}()
					if strings.Contains(out, canary) || strings.Contains(out, "goroutine") {
						t.Fatalf("panic detail leaked:\n%s", out)
					}
					if out == "" {
						t.Fatal("the record must still be written")
					}
				})
			}
		})
	}
}

// ---- point 3: false positives ----------------------------------------------

// redactPassKeys are keys that contain "pass" as (part of) a credential name:
// every one of them must be sensitive, as the contract regex requires.
var redactPassKeys = []string{
	"pass", "Pass", "PASS", "pass1", "pass_code", "passcode", "Passcode", "roomPasscode", "passkey", "passKey", "PassKey",
	"userpass", "user_pass", "userPass", "dbpass", "DBPASS", "basicauthpass", "SMTPPASS", "SMTPPass", "smtp_pass", "smtpPass",
	"PASS_WORD", "pass-word", "passwd", "password", "Password", "passwords", "passphrase", "Passphrase", "pass_phrase",
	"passWord", "pass-through", "pass_through", "passThrough", "passport", "passed_password", "bypass_password", "compass_pass",
	"passed_pass", "x-pass", "db.pass", "mypass2",
}

// redactBenignPassKeys are the closed list of benign whole words (and keys made
// of them): not credentials.
var redactBenignPassKeys = []string{
	"passed", "Passed", "PASSED", "passing", "passes", "passive", "compass", "bypass", "bypassed", "passthrough",
	"passenger", "passage", "bypass_lobby", "bypassLobby", "BypassLobby", "tests_passed", "hasPassed", "is-passive",
	"passed.count", "passenger_id", "compass2", "bypass_passage",
}

func TestRedactIsSensitiveKeyBoundaries(t *testing.T) {
	for _, key := range redactPassKeys {
		if !IsSensitiveKey(key) {
			t.Errorf("IsSensitiveKey(%q) = false: every occurrence of pass is sensitive", key)
		}
	}
	for _, key := range redactBenignPassKeys {
		if IsSensitiveKey(key) {
			t.Errorf("IsSensitiveKey(%q) = true: benign whole word", key)
		}
	}
	// The exemption covers the benign token only, never the rest of the key.
	for _, key := range []string{"bypass_token", "bypass_secret", "passed_token", "bypassApiKey", "compass_cookie", "bypass_ticket", "passengerJwt"} {
		if !IsSensitiveKey(key) {
			t.Errorf("IsSensitiveKey(%q) = false: another sensitive word is present", key)
		}
	}
	tests := []struct {
		key  string
		want bool
	}{
		{"sdpless", true}, // sdp stays a substring rule
		{"secret", true}, {"secretKey", true}, {"tokenValue", true}, {"apiKeyId", true}, {"jwt", true}, {"private_key", true},
		{"privateKey", true}, {"ticket", true}, {"connect_ticket", true}, {"Ticket", true},
		// tokens: the word is the rule; the scalar allowlist handles the numbers
		{"max_tokens", true}, {"prompt_tokens", true}, {"token_expired", true}, {"credential_ttl", true},
		{"sdpMid", true}, {"sdpMLineIndex", true},
	}
	for _, tt := range tests {
		if got := IsSensitiveKey(tt.key); got != tt.want {
			t.Errorf("IsSensitiveKey(%q) = %v, want %v", tt.key, got, tt.want)
		}
	}
}

// The same names, as attribute keys, map keys, struct fields, free-text pairs,
// JSON and headers.
func TestRedactCanaryPassKeyVariants(t *testing.T) {
	var cases []canaryCase
	for _, key := range redactPassKeys {
		cases = append(cases,
			canaryCase{"attr " + key, func(l *slog.Logger) { l.Info("m", key, canary) }},
			canaryCase{"map " + key, func(l *slog.Logger) { l.Info("m", "o", map[string]any{key: canary}) }},
			canaryCase{"kv " + key, func(l *slog.Logger) { l.Info("m", "msg", key+"="+canary+" end") }},
			canaryCase{"colon " + key, func(l *slog.Logger) { l.Info("m", "msg", key+": "+canary) }},
			canaryCase{"json " + key, func(l *slog.Logger) { l.Info("m", "msg", `{"`+key+`":"`+canary+`"}`) }},
			canaryCase{"query " + key, func(l *slog.Logger) { l.Info("m", "msg", "/cb?x=1&"+key+"="+canary) }},
		)
	}
	runCanary(t, cases)

	// And the benign names stay readable in the same shapes.
	for _, key := range redactBenignPassKeys {
		out := capture(t, config.LogConfig{Level: "info", Format: "json"}, func(l *slog.Logger) {
			l.Info(key+"=visible", key, "visible", "o", map[string]any{key: "visible"}, "t", `{"`+key+`":"visible"} `+key+": visible")
		})
		if strings.Contains(out, "redacted") {
			t.Errorf("benign key %q was redacted: %s", key, out)
		}
	}
}

func TestRedactScalarAllowlist(t *testing.T) {
	scalars := []any{120, int64(7), uint(3), 1.5, true, false, 90 * time.Minute}
	allowed := []string{
		"prompt_tokens", "completion_tokens", "total_tokens", "max_tokens", "max_completion_tokens", "tokens_in", "tokens_out",
		"maxTokens", "MaxTokens", "PromptTokens", "max-tokens", "credential_ttl", "sdpMid", "sdpMLineIndex", "token_expired",
		"max_output_tokens_per_hour",
	}
	for _, key := range allowed {
		for _, v := range scalars {
			out := capture(t, config.LogConfig{Level: "info", Format: "json"}, func(l *slog.Logger) {
				l.Info("m", key, v)
				l.With(key, v).WithGroup("g").Info("m", key, v)
				l.Info("m", slog.Group("usage", slog.Any(key, v)))
				l.Info("m", "obj", map[string]any{key: v})
			})
			if strings.Contains(out, "redacted") {
				t.Fatalf("%s=%v (%T) must stay readable:\n%s", key, v, v, out)
			}
		}
		// A string is never allowed: the allowlist is about numbers and flags.
		out := capture(t, config.LogConfig{Level: "info", Format: "json"}, func(l *slog.Logger) {
			l.Info("m", key, canary)
			l.Info("m", "obj", map[string]any{key: canary}, "o2", map[string]any{key: []string{canary}})
		})
		if strings.Contains(out, canary) {
			t.Fatalf("string under %s leaked:\n%s", key, out)
		}
	}
	// Not on the allowlist: numbers stay redacted.
	for _, key := range []string{"pin_secret", "password", "api_key", "token", "pwd", "ticket", "sdp"} {
		out := capture(t, config.LogConfig{Level: "info", Format: "json"}, func(l *slog.Logger) { l.Info("m", key, 424242, "o", map[string]any{key: 424242}) })
		if strings.Contains(out, "424242") {
			t.Fatalf("number under %s must be redacted:\n%s", key, out)
		}
	}
	// Below a sensitive group everything goes, allowlist included.
	out := capture(t, config.LogConfig{Level: "info", Format: "json"}, func(l *slog.Logger) {
		l.WithGroup("credentials").Info("m", "credential_ttl", 3600)
		l.Info("m", slog.Group("secrets", slog.Int("max_tokens", 5)))
	})
	if strings.Contains(out, "3600") || strings.Contains(out, `"max_tokens":5`) {
		t.Fatalf("sensitive group must redact everything:\n%s", out)
	}
}

func TestRedactAIRequestRecordReadable(t *testing.T) {
	out := capture(t, config.LogConfig{Level: "info", Format: "json"}, func(l *slog.Logger) {
		l.Info("ai done", "capability", "chat", "provider", "ollama", "model", "llama3", "status", 200, "latency_ms", 12, "ttft_ms", 3,
			"input_chars", 10, "output_chars", 40, "byok_host_hash", "abc123",
			slog.Group("usage", slog.Int("prompt_tokens", 120), slog.Int("completion_tokens", 48), slog.Int("total_tokens", 168)),
			"max_tokens", 512, "err_code", "auth.token_expired",
			"sdpMid", "0", "sdpMLineIndex", 0, "credential_ttl", time.Hour, "bypass_lobby", true, "passed", 3, "token_expired", true)
	})
	var m map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &m); err != nil {
		t.Fatal(err)
	}
	usage, _ := m["usage"].(map[string]any)
	if usage["prompt_tokens"] != 120.0 || usage["completion_tokens"] != 48.0 || usage["total_tokens"] != 168.0 {
		t.Fatalf("usage.* must be readable: %v", usage)
	}
	for _, k := range []string{"max_tokens", "sdpMLineIndex", "bypass_lobby", "passed", "token_expired", "credential_ttl", "err_code", "byok_host_hash"} {
		if m[k] == Redacted {
			t.Errorf("%s was redacted: %s", k, out)
		}
	}
	// "sdpMid" is a string ("0" in a real candidate): strings stay redacted.
	if m["sdpMid"] != Redacted {
		t.Errorf("a string under sdpMid must stay redacted: %v", m["sdpMid"])
	}
}

// ---- point 4: prefilter and truncation -------------------------------------

func TestRedactScrubInnocuousStringDoesNotAllocate(t *testing.T) {
	for _, s := range []string{
		"webrtc.offer relayed to peer in room", "0190a3b2-7c1d-7e4f-8a9b-1c2d3e4f5a6b", "12 ms elapsed",
		"https://example.com/path?x=1&y=2", "key=value other: thing", "tests passed=5", "contact=abc",
	} {
		if n := testing.AllocsPerRun(50, func() { _ = ScrubString(s) }); n != 0 {
			t.Errorf("ScrubString(%q) allocated %v times", s, n)
		}
		if got := ScrubString(s); got != s {
			t.Errorf("ScrubString(%q) = %q, must be returned unchanged", s, got)
		}
	}
}

func TestRedactScrubTruncatesLongStrings(t *testing.T) {
	// Boundaries around the limit.
	if s := strings.Repeat("a", maxScrubLen+truncSlack); ScrubString(s) != s {
		t.Fatal("a string within the slack must not be truncated")
	}
	long := strings.Repeat("a quiet line. ", 1<<17) // ~1.8 MiB
	out := ScrubString(long)
	if len(out) > maxScrubLen+64 || !strings.Contains(out, "…[truncated ") || !strings.HasSuffix(out, " bytes]") {
		t.Fatalf("unexpected truncation: len=%d tail=%q", len(out), out[len(out)-40:])
	}
	if again := ScrubString(out); again != out {
		t.Fatal("truncation is not idempotent")
	}

	// A secret before the cut is scrubbed; one after it is dropped with the rest.
	big := "password=" + canary + " " + strings.Repeat("x ", maxScrubLen) + "tail password=" + canary
	if out := ScrubString(big); strings.Contains(out, canary) || !strings.Contains(out, "password=[redacted]") {
		t.Fatalf("unexpected: %.60s...", out)
	}

	// A key cut off right after its separator loses its (partial) token, and
	// scrubbing the result again changes nothing.
	for _, key := range []string{"password=", "token: ", "Authorization: ", "x-api-key=", "passc"} {
		in := strings.Repeat("a", maxScrubLen-len(key)) + key + strings.Repeat("zzzz", 100)
		o := ScrubString(in)
		if !strings.HasSuffix(o, " bytes]") || ScrubString(o) != o {
			t.Fatalf("key %q cut by the truncation: %q", key, o[len(o)-60:])
		}
	}

	// A secret that straddles the cut: the parts before the cut must not give
	// away the token that the cut split.
	filler := strings.Repeat("a quiet line. ", maxScrubLen/14+1)[:maxScrubLen-200]
	jwt := "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwiJHtjYW5hcnl9Ijoi" + strings.Repeat("Q", 300) + ".c2lnbmF0dXJl"
	straddling := map[string]string{
		"url userinfo":  " https://app:" + canary + strings.Repeat("x", 400) + "@db.internal/x",
		"jwt":           " " + jwt,
		"jwt in quotes": ` "token":"` + jwt + `"`,
		"bearer":        " Authorization: Bearer " + canary + strings.Repeat("x", 400),
		"kv":            " password=" + canary + strings.Repeat("x", 400),
		"ticket":        " /ws?t=" + canary + strings.Repeat("x", 400),
		"api key":       " x-api-key: " + canary + strings.Repeat("x", 400),
	}
	for name, tail := range straddling {
		// Every pad moves the cut to another place inside the secret.
		for pad := 0; pad < 200; pad += 13 {
			o := ScrubString(strings.Repeat("a", pad) + filler + tail)
			if strings.Contains(o, canary) || strings.Contains(o, "eyJhbGciOiJIUzI1NiJ9") || strings.Contains(o, "https://app") {
				t.Fatalf("%s (pad %d): secret prefix leaked: %q", name, pad, o[len(o)-120:])
			}
			if again := ScrubString(o); again != o {
				t.Fatalf("%s (pad %d): not idempotent", name, pad)
			}
		}
	}

	// Idempotent on truncated output, wherever the cut falls (also when the
	// replacements make the output longer than the limit).
	for _, unit := range []string{"password=x ", "https://a:b@h ", "Bearer abc ", "t=x&", "candidate:1 ", "eyJabcde.eyJabcde.sig "} {
		in := strings.Repeat(unit, 3*maxScrubLen/len(unit))
		for shift := 0; shift < len(unit); shift += 3 {
			o := ScrubString(in[shift:])
			if again := ScrubString(o); again != o {
				t.Fatalf("unit %q shift %d: not idempotent\n%q\n%q", unit, shift, o[len(o)-80:], again[len(again)-80:])
			}
		}
	}

	// The cut never splits a UTF-8 sequence.
	for cut := 0; cut < 4; cut++ {
		s := strings.Repeat("a", maxScrubLen-cut) + strings.Repeat("é", 200)
		if out := ScrubString(s); !strings.HasSuffix(out, " bytes]") || strings.ContainsRune(out, '�') {
			t.Fatalf("cut=%d: invalid UTF-8 in %q", cut, out[len(out)-60:])
		}
	}
}

// ---- point 5: shared and cyclic graphs -------------------------------------

func TestRedactBoundedOnCyclicAndSharedGraphs(t *testing.T) {
	selfMap := map[string]any{}
	for _, k := range []string{"a", "b", "c", "d", "e"} {
		selfMap[k] = selfMap
	}
	self := &moreNode{Name: "r"}
	self.Kids = []*moreNode{self, self, self, self}
	type dag struct{ A, B *dag }
	d := &dag{}
	for i := 0; i < 20; i++ {
		d = &dag{A: d, B: d}
	}
	for name, v := range map[string]any{"map with five self keys": selfMap, "pointer cycle": self, "shared dag": d} {
		var buf bytes.Buffer
		start := time.Now()
		slog.New(NewRedactHandler(slog.NewJSONHandler(&buf, nil), RedactOptions{})).Info("m", "v", v)
		if el := time.Since(start); el > 2*time.Second {
			t.Errorf("%s: took %v", name, el)
		}
		if buf.Len() > 64<<10 {
			t.Errorf("%s: %d bytes of output", name, buf.Len())
		}
	}
	var buf bytes.Buffer
	slog.New(NewRedactHandler(slog.NewJSONHandler(&buf, nil), RedactOptions{})).Info("m", "v", self)
	if !strings.Contains(buf.String(), cycleMarker) {
		t.Fatalf("a pointer cycle must be cut at %s: %s", cycleMarker, buf.String())
	}
	buf.Reset()
	slog.New(NewRedactHandler(slog.NewJSONHandler(&buf, nil), RedactOptions{})).Info("m", "v", selfMap)
	if !strings.Contains(buf.String(), cycleMarker) {
		t.Fatalf("a map cycle must be cut at %s: %s", cycleMarker, buf.String())
	}
	// Repeated but acyclic references are not cycles.
	shared := &moreNode{Name: "leaf"}
	buf.Reset()
	slog.New(NewRedactHandler(slog.NewJSONHandler(&buf, nil), RedactOptions{})).Info("m", "v", &moreNode{Name: "root", Kids: []*moreNode{shared, shared}})
	if strings.Contains(buf.String(), cycleMarker) || strings.Count(buf.String(), "leaf") != 2 {
		t.Fatalf("shared acyclic nodes must be rendered twice: %s", buf.String())
	}
}

// ---- point 6: one vocabulary for keys and free text -------------------------

func TestRedactCanaryFreeTextVocabulary(t *testing.T) {
	txt := func(s string) canaryCase {
		return canaryCase{s, func(l *slog.Logger) { l.Info("m", "msg", strings.ReplaceAll(s, "<C>", canary)) }}
	}
	var cases []canaryCase
	for _, s := range []string{
		"passwd=<C>", "secretKey=<C>", "tokenValue: <C>", `{"apiKeyId":"<C>"}`, "password1=<C>", `{\"password\":\"<C>\"}`,
		`password="ab\"<C>"`, `password='ab\'<C>'`, "pwd=<C>", "jwt=<C>", "private_key=<C>", "privateKey: <C>", "x-api-key: <C>",
		"PASSWORD=<C>", "db_pass=<C>", "userPass=<C>", `{"ticket": "<C>"}`, `{"token":"<C>","n":1}`, "access_token=<C>&x=1",
		"token: Bearer <C>", "password=Bearer <C>", "Authorization: Bearer <C>", "Cookie: a=1; b=<C>", "Set-Cookie: s=<C>; Path=/",
		"X-Aedes-BYOK-Key: <C>", "X-Aedes-BYOK-Base-URL: https://<C>.internal/v1", `{\"clavis\":\"<C>\"}`,
		"line1\npassword=<C>\nline3", "Bearer ab%<C>", "pass=<C>",
	} {
		cases = append(cases, txt(s))
	}
	runCanary(t, cases)
}

// ---- point 7: map keys and net/url types -----------------------------------

func TestRedactMapKeysAreScrubbed(t *testing.T) {
	runCanary(t, []canaryCase{
		{"bearer key", func(l *slog.Logger) { l.Info("m", "m", map[string]int{"Bearer " + canary: 1}) }},
		{"kv key", func(l *slog.Logger) { l.Info("m", "m", map[string]int{"password=" + canary: 1}) }},
		{"url key", func(l *slog.Logger) { l.Info("m", "m", map[string]int{"https://u:" + canary + "@h/": 1}) }},
		{"stringer key", func(l *slog.Logger) { l.Info("m", "m", map[*redactStringer]int{{s: "token=" + canary}: 1}) }},
		{"slice of maps", func(l *slog.Logger) { l.Info("m", "m", []map[string]int{{"Bearer " + canary: 1}}) }},
	})
}

func TestRedactNetURLTypes(t *testing.T) {
	u, err := url.Parse("https://app:" + canary + "@h/p?t=" + canary + "&x=1&access_token=" + canary)
	if err != nil {
		t.Fatal(err)
	}
	runCanary(t, []canaryCase{
		{"*url.URL", func(l *slog.Logger) { l.Info("m", "u", u) }},
		{"url.URL value", func(l *slog.Logger) { l.Info("m", "u", *u) }},
		{"url.URL in struct", func(l *slog.Logger) { l.Info("m", "c", struct{ Target url.URL }{*u}) }},
		{"url.URL in []any", func(l *slog.Logger) { l.Info("m", "c", []any{*u, u}) }},
		{"*url.Userinfo", func(l *slog.Logger) { l.Info("m", "ui", url.UserPassword("u", canary), "token", "x") }},
		{"*url.Userinfo in map", func(l *slog.Logger) {
			l.Info("m", "ui", map[string]any{"a": url.UserPassword("u", canary)}, "token", "x")
		}},
		{"*url.Error", func(l *slog.Logger) { l.Info("m", "err", &url.Error{Op: "Get", URL: u.String(), Err: errors.New("x")}) }},
	})

	out := capture(t, config.LogConfig{Level: "info", Format: "json"}, func(l *slog.Logger) {
		l.Info("m", "ui", url.UserPassword("alice", canary), "plain", u.Host)
	})
	if !strings.Contains(out, `"ui":"alice"`) {
		t.Fatalf("*url.Userinfo must show the username only: %s", out)
	}
	out = capture(t, config.LogConfig{Level: "info", Format: "json"}, func(l *slog.Logger) { l.Info("m", "u", *u, "p", u) })
	if strings.Count(out, "https://[redacted]@h/p?t=REDACTED&x=1&access_token=[redacted]") != 2 {
		t.Fatalf("url.URL must render redacted, query included: %s", out)
	}
}

// ---- point 8: SDP and ICE ---------------------------------------------------

func TestRedactCanarySDPAndICE(t *testing.T) {
	sdp := "v=0\r\no=- 4611731400430051336 2 IN IP4 10.1.2.3\r\ns=-\r\nt=0 0\r\na=fingerprint:sha-256 " + canary + "\r\n" +
		"m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nc=IN IP4 203.0.113.5\r\na=ice-ufrag:" + canary + "\r\na=ice-pwd:" + canary + "\r\n" +
		"a=candidate:1 1 udp 2113937151 192.168.1.5 5000 typ host\r\n"
	fragment := "m=audio 9 UDP 0\r\nc=IN IP4 10.1.2.3\r\na=ice-ufrag:x\r\na=ice-pwd:" + canary + "\r\n"
	runCanary(t, []canaryCase{
		{"body", func(l *slog.Logger) { l.Info("m", "body", sdp) }},
		{"body %q", func(l *slog.Logger) { l.Info("m", "msg", fmt.Sprintf("bad offer %q", sdp)) }},
		{"body in error", func(l *slog.Logger) { l.Info("m", "err", fmt.Errorf("parse: %s", sdp)) }},
		{"body bare LF", func(l *slog.Logger) { l.Info("m", "body", strings.ReplaceAll(sdp, "\r\n", "\n")) }},
		{"fragment without v=0", func(l *slog.Logger) { l.Info("m", "body", fragment) }},
		{"fragment %q", func(l *slog.Logger) { l.Info("m", "msg", fmt.Sprintf("%q", fragment)) }},
		{"ice-pwd line", func(l *slog.Logger) { l.Info("m", "line", "a=ice-pwd:"+canary) }},
		{"ice-ufrag line", func(l *slog.Logger) { l.Info("m", "line", "a=ice-ufrag:"+canary) }},
		{"fingerprint line", func(l *slog.Logger) { l.Info("m", "line", "a=fingerprint:sha-256 "+canary) }},
		{"candidate line", func(l *slog.Logger) { l.Info("m", "line", "a=candidate:1 1 udp 1 "+canary+" 5000 typ host") }},
		{"c= line", func(l *slog.Logger) { l.Info("m", "line", "c=IN IP4 "+canary) }},
		{"c= line v6", func(l *slog.Logger) { l.Info("m", "line", "c=IN IP6 "+canary) }},
		{"o= line", func(l *slog.Logger) { l.Info("m", "line", "o=- 1 2 IN IP4 "+canary) }},
	})

	// Addresses of the connection and candidate lines must not survive either.
	out := ScrubString(fragment + "a=candidate:1 1 udp 2113937151 192.168.1.9 5000 typ host\r\n")
	for _, bad := range []string{"10.1.2.3", "192.168.1.9", canary} {
		if strings.Contains(out, bad) {
			t.Fatalf("%q survived: %q", bad, out)
		}
	}
	if !strings.Contains(out, "m=audio 9 UDP 0") {
		t.Fatalf("the media line is not a credential: %q", out)
	}
}

// ---- point 9: privacy transforms everywhere --------------------------------

func TestRedactPrivacyAppliesInsideValuesAndKeyVariants(t *testing.T) {
	cfg := config.LogConfig{Level: "info", Format: "json", AnonymizeIP: true, HashRoomIDs: true}
	const room = "board-meeting-2026"
	hashed := HashRoomID(room)
	out := capture(t, cfg, func(l *slog.Logger) {
		l.Info("m",
			"roomId", room, "RoomID", room, "remote_addr", "203.0.113.9:5", "RemoteAddr", "203.0.113.9:5", "remoteIp", "203.0.113.9",
			"obj", map[string]any{"room_id": room, "remote_ip": "203.0.113.9", "nested": []any{map[string]any{"roomId": room}}},
			"client", moreClient{RemoteAddr: "203.0.113.9:5", RoomID: room, Name: "n"},
			"ptr", &moreClient{RemoteAddr: "[2001:db8:1:2::9]:5", RoomID: room},
			"ip", net.ParseIP("198.51.100.200"),
			slog.Group("g", slog.Any("m", map[string]string{"client_ip": "203.0.113.9"})),
		)
		l.With("obj", map[string]any{"room_id": room}).WithGroup("g").Info("m")
		l.Info("m", "attr", slog.Attr{Key: "room_id", Value: slog.StringValue(room)}, "v", []any{slog.String("room_id", room), slog.String("remote_ip", "203.0.113.9")})
	})
	for _, bad := range []string{room, "203.0.113.9", "203.0.113.200", "198.51.100.200", "2001:db8:1:2"} {
		if strings.Contains(out, bad) {
			t.Fatalf("%q must not appear:\n%s", bad, out)
		}
	}
	if strings.Count(out, hashed) != 9 || !strings.Contains(out, "203.0.113.0") || !strings.Contains(out, "198.51.100.0") || !strings.Contains(out, "2001:db8:1::") {
		t.Fatalf("expected hashed ids and truncated addresses:\n%s", out)
	}

	// Disabled: nothing is touched.
	out = capture(t, config.LogConfig{Level: "info", Format: "json"}, func(l *slog.Logger) {
		l.Info("m", "obj", map[string]any{"room_id": room, "remote_ip": "203.0.113.9"})
	})
	if !strings.Contains(out, room) || !strings.Contains(out, "203.0.113.9") {
		t.Fatalf("privacy transforms must be off by default: %s", out)
	}
}

func TestRedactRoomHashKey(t *testing.T) {
	key := []byte("process-key-0123456789abcdef")
	const room = "board-meeting-2026"
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(room))
	want := hex.EncodeToString(mac.Sum(nil))[:16]

	if got := HashRoomIDWithKey(key, room); got != want {
		t.Fatalf("HashRoomIDWithKey = %s, want HMAC-SHA256 truncated %s", got, want)
	}
	if want == HashRoomID(room) || HashRoomIDWithKey([]byte("other-key"), room) == want {
		t.Fatal("the keyed hash must depend on the key and differ from the plain one")
	}
	if HashRoomIDWithKey(nil, room) != HashRoomID(room) || HashRoomIDWithKey([]byte{}, room) != HashRoomID(room) {
		t.Fatal("an empty key means the plain hash")
	}

	cfg := config.LogConfig{Level: "info", Format: "json", HashRoomIDs: true}
	var buf bytes.Buffer
	l := New(cfg, &buf, WithRoomHashKey(key))
	l.Info("m", "room_id", room)
	l.With("room_id", room).Info("m", "o", map[string]any{"roomId": room})
	out := buf.String()
	if strings.Count(out, want) != 3 || strings.Contains(out, HashRoomID(room)) || strings.Contains(out, room) {
		t.Fatalf("keyed hash expected everywhere:\n%s", out)
	}
	// Without the option: plain hash; the caller's key slice is not retained.
	key2 := []byte("mutable-key-0123456789")
	h := NewRedactHandler(slog.NewJSONHandler(&buf, nil), RedactOptions{HashRoomIDs: true, RoomHashKey: key2})
	copy(key2, "XXXXXXXXXXXXXXXXXXXXXX")
	buf.Reset()
	slog.New(h).Info("m", "room_id", room)
	if !strings.Contains(buf.String(), HashRoomIDWithKey([]byte("mutable-key-0123456789"), room)) {
		t.Fatalf("the handler must copy the key: %s", buf.String())
	}
}

// ---- RoomHashKey never prints -------------------------------------------------

func TestRedactSecretKeyNeverPrints(t *testing.T) {
	ro := RedactOptions{HashRoomIDs: true, RoomHashKey: SecretKey(canary)}
	var plain bytes.Buffer
	bare := slog.New(slog.NewJSONHandler(&plain, nil)) // not even the redacting handler is needed
	bare.Info("m", "opts", ro, "key", ro.RoomHashKey, "ptr", &ro)

	renderings := []string{
		plain.String(),
		fmt.Sprintf("%v|%+v|%s|%#v|%q|%x", ro, ro, ro.RoomHashKey, ro, ro.RoomHashKey, ro.RoomHashKey),
		fmt.Sprint(&ro, ro.RoomHashKey),
	}
	if b, err := json.Marshal(ro); err != nil {
		t.Fatal(err)
	} else {
		renderings = append(renderings, string(b))
	}
	if b, err := ro.RoomHashKey.MarshalText(); err != nil {
		t.Fatal(err)
	} else {
		renderings = append(renderings, string(b))
	}
	for i, r := range renderings {
		if strings.Contains(r, canary) {
			t.Errorf("rendering %d leaks the key: %s", i, r)
		}
	}
	hexKey := hex.EncodeToString([]byte(canary))
	for i, r := range renderings[:2] {
		if strings.Contains(r, hexKey) && i == 0 {
			t.Errorf("hex of the key in %d: %s", i, r)
		}
	}
	runCanary(t, []canaryCase{
		{"options struct", func(l *slog.Logger) { l.Info("m", "opts", ro, "token", "x") }},
		{"options pointer", func(l *slog.Logger) { l.Info("m", "opts", &ro, "token", "x") }},
		{"key alone", func(l *slog.Logger) { l.Info("m", "k", ro.RoomHashKey, "token", "x") }},
	})
	// The key still works.
	if HashRoomIDWithKey(ro.RoomHashKey, "r") == HashRoomID("r") {
		t.Fatal("the key must still be usable for hashing")
	}
}

// ---- point 4: ticket delimiters and the %v rendering of url.Values ------------

func TestRedactTicketDelimitersAndMapRendering(t *testing.T) {
	tests := []struct{ name, in, want string }{
		{"after bracket", "q=[t=abc]", "q=[t=REDACTED]"},
		{"after brace", "{t=abc}", "{t=REDACTED}"},
		{"after vertical tab", "x\vt=abc", "x\vt=REDACTED"},
		{"after form feed", "x\ft=abc", "x\ft=REDACTED"},
		{"ct after bracket", "[ct=abc]", "[ct=REDACTED]"},
		{"url.Values %v", fmt.Sprint(url.Values{"t": {"abc"}}), "map[t:[REDACTED]]"},
		{"url.Values %v two values", fmt.Sprint(url.Values{"t": {"abc", "def"}}), "map[t:[REDACTED]]"},
		{"url.Values %v ct and others", fmt.Sprint(url.Values{"ct": {"abc"}, "x": {"1"}}), "map[ct:[REDACTED] x:[1]]"},
		{"url.Values %+v", fmt.Sprintf("%+v", url.Values{"a": {"1"}, "t": {"abc"}}), "map[a:[1] t:[REDACTED]]"},
		{"form in struct %v", fmt.Sprintf("%v", struct{ Form url.Values }{url.Values{"t": {"abc"}}}), "{map[t:[REDACTED]]}"},
		{"t: with a plain value is not a ticket", "worker t: 5s", "worker t: 5s"},
		{"cat inside a word", "map[cat:[x]]", "map[cat:[x]]"},
	}
	for _, tt := range tests {
		if got := ScrubString(tt.in); got != tt.want {
			t.Errorf("%s: ScrubString(%q)\n got %q\nwant %q", tt.name, tt.in, got, tt.want)
		}
	}
	runCanary(t, []canaryCase{
		{"%v of url.Values", func(l *slog.Logger) { l.Info("m", "msg", fmt.Sprint(url.Values{"t": {canary}})) }},
		{"%v of url.Values, two values", func(l *slog.Logger) { l.Info("m", "msg", fmt.Sprint(url.Values{"t": {"a", canary}})) }},
		{"%v of a form", func(l *slog.Logger) { l.Info("m", "err", fmt.Errorf("bad form %v", url.Values{"ct": {canary}})) }},
		{"after bracket", func(l *slog.Logger) { l.Info("m", "msg", "["+"t="+canary+"]") }},
		{"after brace", func(l *slog.Logger) { l.Info("m", "msg", "{ct="+canary+"}") }},
		{"after vertical tab", func(l *slog.Logger) { l.Info("m", "msg", "x\vt="+canary) }},
		{"after form feed", func(l *slog.Logger) { l.Info("m", "msg", "x\ft="+canary) }},
	})
}
