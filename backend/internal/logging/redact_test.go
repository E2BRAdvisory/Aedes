package logging

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"testing"
	"testing/slogtest"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// canary is the stand-in for a secret: it must never appear in any output.
const canary = "CANARYx9f3b7c1d2e8a4605"

// ---- fixtures ---------------------------------------------------------------

type redactValuer struct{ v slog.Value }

func (r redactValuer) LogValue() slog.Value { return r.v }

type redactPanicValuer struct{}

func (redactPanicValuer) LogValue() slog.Value { panic("boom " + canary) }

type redactStringer struct{ s string }

func (r *redactStringer) String() string { return r.s }

type redactMarshaler struct{ Token, Name string }

func (r redactMarshaler) MarshalJSON() ([]byte, error) {
	return json.Marshal(map[string]string{"token": r.Token, "name": r.Name})
}

type redactTextMarshaler struct{ s string }

func (r redactTextMarshaler) MarshalText() ([]byte, error) { return []byte(r.s), nil }

type redactErr struct{ Token string }

func (e redactErr) Error() string { return "upstream failed: Bearer " + e.Token }

type redactCreds struct {
	Name     string
	Password string `json:"password"`
	Note     string
	Nested   *redactCreds
	Secret   config.Secret
	hidden   string //nolint:unused // unexported fields must be skipped, not dereferenced
}

type redactAny struct{ Opaque any }

// ---- harness ---------------------------------------------------------------

type redactVariant struct {
	name string
	cfg  config.LogConfig
}

func redactVariants() []redactVariant {
	var out []redactVariant
	for _, format := range []string{"json", "text"} {
		for _, priv := range []bool{false, true} {
			out = append(out, redactVariant{
				name: fmt.Sprintf("%s/privacy=%v", format, priv),
				cfg:  config.LogConfig{Level: "debug", Format: format, AnonymizeIP: priv, HashRoomIDs: priv},
			})
		}
	}
	return out
}

// capture runs fn against a logger built by New for cfg and returns the output.
func capture(t *testing.T, cfg config.LogConfig, fn func(l *slog.Logger)) string {
	t.Helper()
	var buf bytes.Buffer
	fn(New(cfg, &buf))
	out := buf.String()
	if cfg.Format == "json" {
		for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
			if line != "" && !json.Valid([]byte(line)) {
				t.Fatalf("invalid JSON line: %s", line)
			}
		}
	}
	return out
}

// ---- canary: every path of the handler -------------------------------------

func TestRedactCanaryEveryHandlerPath(t *testing.T) {
	secret := config.Secret(canary)
	nested := &redactCreds{Name: "inner", Note: "Bearer " + canary}
	cyclic := map[string]any{"name": "loop"}
	cyclic["self"] = cyclic
	cyclic["note"] = "password=" + canary

	cases := []canaryCase{
		// sensitive keys, at top level
		{"key password", func(l *slog.Logger) { l.Info("m", "password", canary) }},
		{"key Password", func(l *slog.Logger) { l.Info("m", "Password", canary) }},
		{"key passwd-ish user_password", func(l *slog.Logger) { l.Info("m", "user_password", canary) }},
		{"key pass", func(l *slog.Logger) { l.Info("m", "pass", canary) }},
		{"key secret", func(l *slog.Logger) { l.Info("m", "client_secret", canary) }},
		{"key token", func(l *slog.Logger) { l.Info("m", "access_token", canary) }},
		{"key api_key", func(l *slog.Logger) { l.Info("m", "api_key", canary) }},
		{"key apiKey", func(l *slog.Logger) { l.Info("m", "apiKey", canary) }},
		{"key api-key", func(l *slog.Logger) { l.Info("m", "x-api-key", canary) }},
		{"key Authorization", func(l *slog.Logger) { l.Info("m", "Authorization", "Basic "+canary) }},
		{"key Cookie", func(l *slog.Logger) { l.Info("m", "Cookie", "sid="+canary) }},
		{"key credential", func(l *slog.Logger) { l.Info("m", "credential", canary) }},
		{"key clavis", func(l *slog.Logger) { l.Info("m", "clavis", canary) }},
		{"key sdp", func(l *slog.Logger) { l.Info("m", "sdp", canary) }},
		{"key byok key", func(l *slog.Logger) { l.Info("m", "X-Aedes-BYOK-Key", canary) }},
		{"key byok base url", func(l *slog.Logger) { l.Info("m", "X-Aedes-BYOK-Base-URL", "https://u:"+canary+"@h/v1") }},
		{"key with int value", func(l *slog.Logger) { l.Info("m", "pin_secret", 424242) }},
		{"key with any value", func(l *slog.Logger) { l.Info("m", slog.Any("token", []string{canary})) }},
		{"key with bytes value", func(l *slog.Logger) { l.Info("m", slog.Any("api_key", []byte(canary))) }},
		{"key with group value", func(l *slog.Logger) { l.Info("m", slog.Group("password", slog.String("a", canary))) }},

		// groups
		{"slog.Group nested", func(l *slog.Logger) {
			l.Info("m", slog.Group("req", slog.Group("auth", slog.String("password", canary))))
		}},
		{"slog.Group sensitive name", func(l *slog.Logger) {
			l.Info("m", slog.Group("credentials", slog.String("user", "u"), slog.String("v", canary)))
		}},
		{"slog.Group inline", func(l *slog.Logger) { l.Info("m", slog.Group("", slog.String("token", canary))) }},
		{"slog.Group string leaf", func(l *slog.Logger) {
			l.Info("m", slog.Group("http", slog.String("url", "https://u:"+canary+"@h/")))
		}},
		{"WithGroup then attr", func(l *slog.Logger) { l.WithGroup("g").Info("m", "token", canary) }},
		{"WithGroup sensitive name", func(l *slog.Logger) { l.WithGroup("password").Info("m", "anything", canary) }},
		{"WithGroup sensitive name nested", func(l *slog.Logger) {
			l.WithGroup("secrets").WithGroup("inner").Info("m", "x", canary, slog.Group("y", slog.String("z", canary)))
		}},
		{"With preconfigured", func(l *slog.Logger) { l.With("password", canary).Info("m") }},
		{"With preconfigured string value", func(l *slog.Logger) { l.With("url", "https://u:"+canary+"@h/").Info("m") }},
		{"With then WithGroup", func(l *slog.Logger) { l.With("a", 1).WithGroup("g").With("token", canary).Info("m") }},
		{"WithGroup sensitive then With", func(l *slog.Logger) { l.WithGroup("password").With("x", canary).Info("m") }},
		{"With group attr", func(l *slog.Logger) { l.With(slog.Group("g", slog.String("secret", canary))).Info("m") }},
		{"With LogValuer", func(l *slog.Logger) {
			l.With("v", redactValuer{slog.GroupValue(slog.String("password", canary))}).Info("m")
		}},

		// message
		{"message", func(l *slog.Logger) { l.Info("connect failed: password=" + canary) }},
		{"message bearer", func(l *slog.Logger) { l.Info("got Bearer " + canary) }},

		// string values
		{"value url userinfo", func(l *slog.Logger) { l.Info("m", "dsn", "postgres://app:"+canary+"@db:5432/x") }},
		{"value url userinfo only user", func(l *slog.Logger) { l.Info("m", "u", "https://"+canary+"@github.com/x") }},
		{"value url password with at", func(l *slog.Logger) { l.Info("m", "u", "https://app:p@"+canary+"@db/x") }},
		{"value bearer", func(l *slog.Logger) { l.Info("m", "h", "Bearer "+canary) }},
		{"value bearer lowercase", func(l *slog.Logger) { l.Info("m", "h", "bearer "+canary) }},
		{"value ticket t", func(l *slog.Logger) { l.Info("m", "uri", "/ws?t="+canary) }},
		{"value ticket ct", func(l *slog.Logger) { l.Info("m", "uri", "/ws?a=1&ct="+canary+"&b=2") }},
		{"value raw query", func(l *slog.Logger) { l.Info("m", "query", "t="+canary+"&x=1") }},
		{"value byok header", func(l *slog.Logger) { l.Info("m", "hdr", "X-Aedes-BYOK-Key: "+canary) }},
		{"value byok base-url", func(l *slog.Logger) { l.Info("m", "hdr", "x-aedes-byok-base-url="+canary) }},
		{"value cookie header", func(l *slog.Logger) { l.Info("m", "hdr", "Cookie: a=1; sid="+canary+"; b=2") }},
		{"value authorization basic", func(l *slog.Logger) { l.Info("m", "hdr", "Authorization: Basic "+canary) }},
		{"value kv password", func(l *slog.Logger) { l.Info("m", "txt", "login password="+canary+" failed") }},
		{"value kv json", func(l *slog.Logger) { l.Info("m", "txt", `{"api_key":"`+canary+`","x":1}`) }},
		{"value kv clavis", func(l *slog.Logger) { l.Info("m", "txt", "clavis: "+canary) }},
		{"value kv access_token query", func(l *slog.Logger) { l.Info("m", "txt", "/cb?access_token="+canary+"&x=1") }},
		{"value jwt", func(l *slog.Logger) {
			l.Info("m", "txt", "token eyJhbGciOiJIUzI1NiJ9."+canary+".c2lnbmF0dXJl")
		}},
		{"value jwt bare", func(l *slog.Logger) { l.Info("m", "txt", "eyJhbGciOiJIUzI1NiJ9.eyJ"+canary+".c2ln") }},
		{"value pem", func(l *slog.Logger) {
			l.Info("m", "pem", "-----BEGIN PRIVATE KEY-----\n"+canary+"\n-----END PRIVATE KEY-----")
		}},
		{"value pem truncated", func(l *slog.Logger) { l.Info("m", "pem", "x -----BEGIN RSA PRIVATE KEY-----\n"+canary) }},
		{"value sdp body", func(l *slog.Logger) {
			l.Info("m", "body", "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\na=ice-pwd:"+canary+"\r\nm=audio 9 UDP 0 8\r\n")
		}},
		{"value ice candidate", func(l *slog.Logger) {
			l.Info("m", "line", "candidate:1 1 udp 2113937151 "+canary+" 5000 typ host")
		}},

		// containers
		{"[]any", func(l *slog.Logger) { l.Info("m", "list", []any{"a", "Bearer " + canary, 3}) }},
		{"[]any nested", func(l *slog.Logger) { l.Info("m", "list", []any{[]any{map[string]any{"password": canary}}}) }},
		{"[]string", func(l *slog.Logger) { l.Info("m", "list", []string{"x", "https://u:" + canary + "@h/"}) }},
		{"array", func(l *slog.Logger) { l.Info("m", "list", [2]string{"x", "password=" + canary}) }},
		{"map[string]any", func(l *slog.Logger) { l.Info("m", "obj", map[string]any{"password": canary, "ok": 1}) }},
		{"map value scrub", func(l *slog.Logger) { l.Info("m", "obj", map[string]any{"url": "https://u:" + canary + "@h/"}) }},
		{"map[string]string", func(l *slog.Logger) { l.Info("m", "obj", map[string]string{"token": canary}) }},
		{"map non-string key", func(l *slog.Logger) { l.Info("m", "obj", map[int]string{1: "Bearer " + canary}) }},
		{"http.Header", func(l *slog.Logger) {
			l.Info("m", "hdr", http.Header{"Authorization": {"Bearer " + canary}, "X-Aedes-Byok-Key": {canary}, "Cookie": {canary}})
		}},
		{"url.Values", func(l *slog.Logger) { l.Info("m", "q", url.Values{"token": {canary}, "t": {"x"}}) }},
		{"*url.URL userinfo", func(l *slog.Logger) {
			u, _ := url.Parse("https://app:" + canary + "@h/p")
			l.Info("m", "u", u)
		}},
		{"struct", func(l *slog.Logger) { l.Info("m", "c", redactCreds{Name: "n", Password: canary}) }},
		{"struct value scrub", func(l *slog.Logger) { l.Info("m", "c", redactCreds{Note: "token=" + canary}) }},
		{"struct pointer", func(l *slog.Logger) { l.Info("m", "c", &redactCreds{Password: canary}) }},
		{"struct nested pointer", func(l *slog.Logger) { l.Info("m", "c", redactCreds{Nested: nested}) }},
		{"struct in slice", func(l *slog.Logger) { l.Info("m", "c", []redactCreds{{Password: canary}}) }},
		{"struct in map", func(l *slog.Logger) { l.Info("m", "c", map[string]*redactCreds{"a": {Password: canary}}) }},
		{"struct with interface field", func(l *slog.Logger) { l.Info("m", "c", redactAny{Opaque: map[string]any{"clavis": canary}}) }},
		{"struct with Secret field", func(l *slog.Logger) { l.Info("m", "c", redactCreds{Name: "n", Secret: secret}) }},
		{"json.Marshaler", func(l *slog.Logger) { l.Info("m", "c", redactMarshaler{Token: canary, Name: "n"}) }},
		{"TextMarshaler", func(l *slog.Logger) { l.Info("m", "c", redactTextMarshaler{"Bearer " + canary}) }},
		{"Stringer", func(l *slog.Logger) { l.Info("m", "c", &redactStringer{"password=" + canary}) }},
		{"[]byte", func(l *slog.Logger) { l.Info("m", "b", []byte("Bearer "+canary)) }},
		{"cyclic map", func(l *slog.Logger) { l.Info("m", "c", cyclic) }},
		{"slog.Attr in []any", func(l *slog.Logger) { l.Info("m", "list", []any{slog.String("password", canary)}) }},
		{"slog.Value in []any", func(l *slog.Logger) { l.Info("m", "list", []any{slog.StringValue("Bearer " + canary)}) }},

		// errors
		{"error url creds", func(l *slog.Logger) {
			l.Error("m", "err", fmt.Errorf("dial postgres://app:%s@db:5432/x: %w", canary, io.EOF))
		}},
		{"error wrapped", func(l *slog.Logger) {
			l.Error("m", "err", fmt.Errorf("layer2: %w", fmt.Errorf("layer1 https://u:%s@h/: %w", canary, io.EOF)))
		}},
		{"error joined", func(l *slog.Logger) {
			l.Error("m", "err", errors.Join(io.EOF, fmt.Errorf("Authorization: Bearer %s", canary)))
		}},
		{"error *url.Error", func(l *slog.Logger) {
			l.Error("m", "err", &url.Error{Op: "Get", URL: "https://u:" + canary + "@h/?t=" + canary, Err: io.EOF})
		}},
		{"error custom type", func(l *slog.Logger) { l.Error("m", "err", redactErr{Token: canary}) }},
		{"error in []any", func(l *slog.Logger) { l.Error("m", "errs", []any{redactErr{Token: canary}}) }},
		{"error in map", func(l *slog.Logger) { l.Error("m", "errs", map[string]error{"e": redactErr{Token: canary}}) }},
		{"error in struct", func(l *slog.Logger) { l.Error("m", "c", redactAny{Opaque: redactErr{Token: canary}}) }},
		{"error in group", func(l *slog.Logger) { l.Error("m", slog.Group("g", slog.Any("err", redactErr{Token: canary}))) }},
		{"error under custom key", func(l *slog.Logger) { l.Error("m", slog.Any("failure", redactErr{Token: canary})) }},

		// LogValuer
		{"LogValuer group", func(l *slog.Logger) {
			l.Info("m", "v", redactValuer{slog.GroupValue(slog.String("password", canary), slog.Int("n", 1))})
		}},
		{"LogValuer string", func(l *slog.Logger) { l.Info("m", "v", redactValuer{slog.StringValue("Bearer " + canary)}) }},
		{"LogValuer any", func(l *slog.Logger) {
			l.Info("m", "v", redactValuer{slog.AnyValue(map[string]any{"token": canary})})
		}},
		{"LogValuer chain", func(l *slog.Logger) {
			l.Info("m", "v", redactValuer{slog.AnyValue(redactValuer{slog.StringValue("password=" + canary)})})
		}},
		{"LogValuer in []any", func(l *slog.Logger) {
			l.Info("m", "v", []any{redactValuer{slog.StringValue("Bearer " + canary)}})
		}},
		{"LogValuer in struct", func(l *slog.Logger) {
			l.Info("m", "v", redactAny{Opaque: redactValuer{slog.StringValue("Bearer " + canary)}})
		}},
		{"LogValuer panics", func(l *slog.Logger) { l.Info("m", "v", redactPanicValuer{}) }},
		{"nil Stringer pointer", func(l *slog.Logger) {
			var p *redactStringer
			l.Info("m", "v", p, "token", canary)
		}},

		// config.Secret (already redacted by its type; must stay so through the handler)
		{"Secret", func(l *slog.Logger) { l.Info("m", "v", secret) }},
		{"Secret under sensitive-less key", func(l *slog.Logger) { l.Info("m", "turn", secret) }},
		{"Secret in group", func(l *slog.Logger) { l.Info("m", slog.Group("g", slog.Any("v", secret))) }},
		{"Secret via With", func(l *slog.Logger) { l.With("v", secret).Info("m") }},
		{"Secret in []any", func(l *slog.Logger) { l.Info("m", "v", []any{secret, "x"}) }},
		{"Secret in map", func(l *slog.Logger) { l.Info("m", "v", map[string]any{"v": secret}) }},
		{"Secret slice", func(l *slog.Logger) { l.Info("m", "v", []config.Secret{secret}) }},
		{"Secret pointer", func(l *slog.Logger) { l.Info("m", "v", &secret) }},
		{"Secret %v", func(l *slog.Logger) { l.Info("m", "v", fmt.Sprintf("%v|%s|%+v", secret, secret, secret)) }},
		{"Secret in error", func(l *slog.Logger) { l.Error("m", "err", fmt.Errorf("bad key %v", secret)) }},
		{"Secret in config struct", func(l *slog.Logger) {
			l.Info("m", "auth", config.HostUser{Username: "host", Password: secret})
			l.Info("m", "key", config.APIKey{Name: "k", Key: secret})
		}},
	}

	runCanary(t, cases)
}

type canaryCase struct {
	name string
	log  func(l *slog.Logger)
}

// runCanary runs every case in every variant (JSON/text, privacy on/off) and
// requires that the canary is gone and a redaction marker is present.
func runCanary(t *testing.T, cases []canaryCase) {
	t.Helper()
	for _, v := range redactVariants() {
		t.Run(v.name, func(t *testing.T) {
			for _, tc := range cases {
				t.Run(tc.name, func(t *testing.T) {
					out := capture(t, v.cfg, tc.log)
					if out == "" {
						t.Fatal("no output")
					}
					if strings.Contains(out, canary) {
						t.Fatalf("canary leaked:\n%s", out)
					}
					if lo := strings.ToLower(out); !strings.Contains(lo, "redacted") && !strings.Contains(lo, "unprintable") {
						t.Fatalf("expected a redaction marker:\n%s", out)
					}
				})
			}
		})
	}
}

// TestRedactCanaryAtLowerLevels covers the Enabled/level path: a record below
// the level is dropped, one above is redacted.
func TestRedactCanaryAtLowerLevels(t *testing.T) {
	var buf bytes.Buffer
	l := New(config.LogConfig{Level: "warn", Format: "json"}, &buf)
	l.Debug("m", "password", canary)
	l.Info("m", "password", canary)
	if buf.Len() != 0 {
		t.Fatalf("records below the level must be dropped: %s", buf.String())
	}
	l.Warn("m", "password", canary)
	if out := buf.String(); strings.Contains(out, canary) || !strings.Contains(out, Redacted) {
		t.Fatalf("unexpected output: %s", out)
	}
}

func TestRedactCanaryWithContext(t *testing.T) {
	ctx := WithRoomID(WithRequestID(context.Background(), "req-1"), "room-ctx-1")
	for _, v := range redactVariants() {
		t.Run(v.name, func(t *testing.T) {
			out := capture(t, v.cfg, func(l *slog.Logger) {
				FromContext(ctx, l).InfoContext(ctx, "m", "password", canary)
			})
			if strings.Contains(out, canary) {
				t.Fatalf("password leaked:\n%s", out)
			}
			if v.cfg.HashRoomIDs == strings.Contains(out, "room-ctx-1") {
				t.Fatalf("room_id hashing (%v) not honoured for context attributes:\n%s", v.cfg.HashRoomIDs, out)
			}
		})
	}
}

// ---- values that are not secrets must survive ------------------------------

func TestRedactKeepsHarmlessValues(t *testing.T) {
	for _, v := range redactVariants() {
		if v.cfg.AnonymizeIP { // remote_ip/room_id are transformed there; covered below
			continue
		}
		t.Run(v.name, func(t *testing.T) {
			out := capture(t, v.cfg, func(l *slog.Logger) {
				l.With("conn_id", "c-1").WithGroup("req").Info("hello world",
					"peer_id", "p-1", "type", "room.join", "msg_id", "m-9", "err_code", "room.full",
					"duration_ms", 12, "ok", true, "provider", "ollama", "model", "llama3",
					"url", "https://example.com/path?x=a@b&contact=1",
					"list", []any{"a", 2},
					slog.Group("g", slog.String("capability", "chat")),
				)
			})
			for _, want := range []string{"hello world", "p-1", "room.join", "m-9", "room.full", "12", "ollama", "llama3",
				"https://example.com/path?x=a@b&contact=1", "c-1", "chat"} {
				if !strings.Contains(out, want) {
					t.Errorf("missing %q in:\n%s", want, out)
				}
			}
			if strings.Contains(out, "redacted") {
				t.Errorf("nothing should be redacted:\n%s", out)
			}
		})
	}
}

func TestRedactKeyRegex(t *testing.T) {
	tests := []struct {
		key  string
		want bool
	}{
		{"password", true}, {"Password", true}, {"PASS", true}, {"user_passwd", true}, {"pass_phrase", true},
		{"secret", true}, {"jwt_secret", true}, {"token", true}, {"connect_token", true}, {"api_key", true},
		{"api-key", true}, {"apikey", true}, {"APIKey", true}, {"Authorization", true}, {"Set-Cookie", true},
		{"cookie", true}, {"credential", true}, {"credentials", true}, {"clavis", true}, {"sdp", true},
		{"X-Aedes-BYOK-Key", true}, {"x-aedes-byok-base-url", true}, {"byok_key", true},
		{"request_id", false}, {"conn_id", false}, {"room_id", false}, {"peer_id", false}, {"type", false},
		{"msg_id", false}, {"remote_ip", false}, {"err_code", false}, {"duration_ms", false},
		{"provider", false}, {"model", false}, {"capability", false}, {"", false}, {"key", false},
	}
	for _, tt := range tests {
		if got := IsSensitiveKey(tt.key); got != tt.want {
			t.Errorf("IsSensitiveKey(%q) = %v, want %v", tt.key, got, tt.want)
		}
	}
}

// ---- exact scrubbing results ------------------------------------------------

func TestRedactScrubString(t *testing.T) {
	tests := []struct {
		name, in, want string
	}{
		{"empty", "", ""},
		{"plain", "hello world", "hello world"},
		{"url userinfo", "postgres://app:s3cr3t@db:5432/x", "postgres://[redacted]@db:5432/x"},
		{"url userinfo quoted in error", `Get "https://u:p%40ss@h/x": EOF`, `Get "https://[redacted]@h/x": EOF`},
		{"url user only", "https://tok@github.com/x", "https://[redacted]@github.com/x"},
		{"url password with at sign", "https://u:p@ss@h/x", "https://[redacted]@h/x"},
		{"url without creds untouched", "https://example.com/p?x=a@b", "https://example.com/p?x=a@b"},
		{"url empty password", "ftp://u:@h/x", "ftp://[redacted]@h/x"},
		{"bearer", "Authorization-less Bearer abc.DEF-123_x=", "Authorization-less Bearer [redacted]"},
		{"bearer case", "bearer abc123", "Bearer [redacted]"},
		{"t query", "/ws?t=abc123&x=1", "/ws?t=REDACTED&x=1"},
		{"ct query", "/ws?x=1&ct=abc123", "/ws?x=1&ct=REDACTED"},
		{"t raw query", "t=abc123&x=1", "t=REDACTED&x=1"},
		{"t not a param", "contact=abc&cat=1&fast=1", "contact=abc&cat=1&fast=1"},
		{"t in path untouched", "/tt=1/ct", "/tt=1/ct"},
		{"byok key", "X-Aedes-BYOK-Key: sk-live-123", "X-Aedes-BYOK-Key: [redacted]"},
		{"byok base url", "x-aedes-byok-base-url=https://llm.internal/v1", "x-aedes-byok-base-url=[redacted]"},
		{"cookie header", "Cookie: a=1; b=2", "Cookie: [redacted]"},
		{"authorization header", "authorization: Basic Zm9v", "authorization: [redacted]"},
		{"kv equals", "login password=hunter2 failed", "login password=[redacted] failed"},
		{"kv colon quoted", `api_key: "sk 123" next`, `api_key: [redacted] next`},
		{"kv json", `{"clientSecret":"x y","n":1}`, `{"clientSecret":[redacted],"n":1}`},
		{"kv query", "/cb?access_token=abc&x=1", "/cb?access_token=[redacted]&x=1"},
		{"word not a key", "the token expired", "the token expired"},
		{"passed is not password", "tests passed=5", "tests passed=5"},
		{"jwt", "got eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln here", "got [redacted] here"},
		{"pem", "k=-----BEGIN PRIVATE KEY-----\nAAA\n-----END PRIVATE KEY----- tail", "k=[redacted] tail"},
		{"candidate", "line candidate:1 1 udp 2113937151 10.0.0.5 5000 typ host", "line candidate:[redacted]"},
		{"sdp", "v=0\r\ns=-\r\nm=audio 9 UDP 0\r\n", "[redacted-sdp]"},
		{"v=0 alone is not sdp", "v=0", "v=0"},

		// connect ticket, any position (R1)
		{"t after space", "bad query t=abc", "bad query t=REDACTED"},
		{"ct after space", "bad ct=abc x", "bad ct=REDACTED x"},
		{"t in parentheses", "GET /ws (t=abc)", "GET /ws (t=REDACTED)"},
		{"ticket quoted", `ticket "abc" not found`, `ticket [redacted] not found`},
		{"ticket kv", "ticket=abc", "ticket=[redacted]"},
		{"t inside a word", "cat=1 art=2", "cat=1 art=2"},

		// one vocabulary for keys and free text
		{"passwd", "passwd=abc", "passwd=[redacted]"},
		{"secretKey", "secretKey=abc", "secretKey=[redacted]"},
		{"tokenValue", "tokenValue: abc", "tokenValue: [redacted]"},
		{"apiKeyId json", `{"apiKeyId":"abc"}`, `{"apiKeyId":[redacted]}`},
		{"password1", "password1=abc", "password1=[redacted]"},
		{"escaped json", `{\"password\":\"abc\"}`, `{\"password\":[redacted]}`},
		{"escaped quote in value", `password="ab\"abc" tail`, `password=[redacted] tail`},
		{"token then bearer", "token: Bearer abc rest", "token: [redacted] rest"},
		{"bearer with percent", "Bearer ab%2Fcd", "Bearer [redacted]"},
		{"bypass_lobby is not a key", "bypass_lobby=true", "bypass_lobby=true"},
		{"passed is not a key", "passed: 5", "passed: 5"},
		{"blank then value", "password= next", "password= [redacted]"},
		{"empty value at the end", "password=", "password="},
		{"already redacted", "password=[redacted] next", "password=[redacted] next"},

		// SDP and ICE
		{"sdp escaped", `bad "v=0\r\no=- 1 2 IN IP4 1.2.3.4\r\ns=-\r\n"`, "[redacted-sdp]"},
		{"ice-pwd line", "x a=ice-pwd:abcdef y", "x a=ice-pwd:[redacted]"},
		{"ice-ufrag line", "a=ice-ufrag:abcd", "a=ice-ufrag:[redacted]"},
		{"fingerprint line", "a=fingerprint:sha-256 AA:BB", "a=fingerprint:[redacted]"},
		{"connection line", "m=audio 9 UDP 0\nc=IN IP4 10.1.2.3\nx", "m=audio 9 UDP 0\nc=IN IP4 [redacted]\nx"},
		{"candidate attribute", "a=candidate:1 1 udp 2 10.0.0.1 5 typ host", "a=candidate:[redacted]"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := ScrubString(tt.in)
			if got != tt.want {
				t.Fatalf("ScrubString(%q)\n got %q\nwant %q", tt.in, got, tt.want)
			}
			if again := ScrubString(got); again != got {
				t.Fatalf("not idempotent: %q -> %q", got, again)
			}
		})
	}
}

func FuzzRedactScrubString(f *testing.F) {
	for _, s := range []string{"", "t=", "Bearer ", "a://b:c@", "password=", "-----BEGIN PRIVATE KEY-----", "v=0\nm=", "\x00\xff"} {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, s string) {
		if strings.ContainsAny(s, `"'`) {
			t.Skip("an unbalanced quote in the prefix legitimately changes how the tail is parsed")
		}
		out := ScrubString(s)
		// Whatever surrounds it, a credential in one of the recognised shapes must go.
		for _, tail := range []string{
			"password=" + canary + " x", "Authorization: Bearer " + canary, "Bearer " + canary,
			"token: Bearer " + canary, "https://u:" + canary + "@h/", "&t=" + canary, "?ct=" + canary,
			"X-Aedes-BYOK-Key: " + canary, `"secret":"` + canary + `"`, "Cookie: a=1; " + canary,
			"ticket=" + canary, "passwd=" + canary, `{\"password\":\"` + canary + `\"}`, "a=ice-pwd:" + canary, "x t=" + canary,
		} {
			if got := ScrubString(s + "\n" + tail); strings.Contains(got, canary) {
				t.Fatalf("canary survived in %q -> %q (plain: %q)", s+"\n"+tail, got, out)
			}
		}
	})
}

// ---- the secret type stays redacted through the handler ---------------------

func TestRedactConfigSecretStaysRedacted(t *testing.T) {
	secret := config.Secret(canary)
	for _, v := range redactVariants() {
		t.Run(v.name, func(t *testing.T) {
			out := capture(t, v.cfg, func(l *slog.Logger) {
				l.Info("m", "turn", secret)
			})
			if strings.Contains(out, canary) || !strings.Contains(out, Redacted) {
				t.Fatalf("unexpected output: %s", out)
			}
		})
	}
}

// ---- handler contract ------------------------------------------------------

type redactRecorder struct {
	mu      sync.Mutex
	records []slog.Record
	attrs   []slog.Attr
	groups  []string
	level   slog.Level
}

func (r *redactRecorder) Enabled(_ context.Context, l slog.Level) bool { return l >= r.level }
func (r *redactRecorder) Handle(_ context.Context, rec slog.Record) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.records = append(r.records, rec)
	return nil
}
func (r *redactRecorder) WithAttrs(a []slog.Attr) slog.Handler {
	c := &redactRecorder{level: r.level, attrs: append(append([]slog.Attr{}, r.attrs...), a...), groups: r.groups}
	return c
}
func (r *redactRecorder) WithGroup(n string) slog.Handler {
	return &redactRecorder{level: r.level, attrs: r.attrs, groups: append(append([]string{}, r.groups...), n)}
}

func TestRedactWrapsAnyHandler(t *testing.T) {
	rec := &redactRecorder{level: slog.LevelInfo}
	h := NewRedactHandler(rec, RedactOptions{})
	if h.Enabled(context.Background(), slog.LevelDebug) || !h.Enabled(context.Background(), slog.LevelInfo) {
		t.Fatal("Enabled must delegate")
	}

	h2 := h.WithGroup("g").WithAttrs([]slog.Attr{slog.String("password", canary), slog.Int("n", 1)})
	inner, ok := h2.(*RedactHandler).next.(*redactRecorder)
	if !ok {
		t.Fatalf("wrapper must keep the wrapped handler type, got %T", h2.(*RedactHandler).next)
	}
	if len(inner.groups) != 1 || inner.groups[0] != "g" || len(inner.attrs) != 2 {
		t.Fatalf("WithGroup/WithAttrs not forwarded: %+v", inner)
	}
	if inner.attrs[0].Value.String() != Redacted || inner.attrs[1].Value.Int64() != 1 {
		t.Fatalf("preconfigured attrs not redacted: %v", inner.attrs)
	}
	if h.WithAttrs(nil) != slog.Handler(h) || h.WithGroup("") != slog.Handler(h) {
		t.Fatal("empty WithAttrs/WithGroup must return the receiver")
	}

	// The caller's record is not modified.
	orig := slog.NewRecord(time.Time{}, slog.LevelInfo, "msg password="+canary, 0)
	orig.AddAttrs(slog.String("token", canary))
	if err := h.Handle(context.Background(), orig); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(orig.Message, canary) {
		t.Fatal("the original record must be left untouched")
	}
	orig.Attrs(func(a slog.Attr) bool {
		if a.Value.String() != canary {
			t.Fatalf("original attr mutated: %v", a)
		}
		return true
	})
	got := rec.records[0]
	if strings.Contains(got.Message, canary) {
		t.Fatalf("message not scrubbed: %q", got.Message)
	}
	got.Attrs(func(a slog.Attr) bool {
		if strings.Contains(a.Value.String(), canary) {
			t.Fatalf("attr not redacted: %v", a)
		}
		return true
	})
}

func TestRedactHandlerErrorPropagates(t *testing.T) {
	want := errors.New("sink down")
	h := NewRedactHandler(errHandler{want}, RedactOptions{})
	if err := h.Handle(context.Background(), slog.NewRecord(time.Time{}, slog.LevelInfo, "m", 0)); !errors.Is(err, want) {
		t.Fatalf("got %v", err)
	}
}

type errHandler struct{ err error }

func (errHandler) Enabled(context.Context, slog.Level) bool    { return true }
func (e errHandler) Handle(context.Context, slog.Record) error { return e.err }
func (e errHandler) WithAttrs([]slog.Attr) slog.Handler        { return e }
func (e errHandler) WithGroup(string) slog.Handler             { return e }

func TestRedactSlogtestConformance(t *testing.T) {
	var buf bytes.Buffer
	h := NewHandler(config.LogConfig{Level: "debug", Format: "json"}, &buf)
	results := func() []map[string]any {
		var out []map[string]any
		for _, line := range bytes.Split(buf.Bytes(), []byte{'\n'}) {
			if len(line) == 0 {
				continue
			}
			var m map[string]any
			if err := json.Unmarshal(line, &m); err != nil {
				t.Fatal(err)
			}
			out = append(out, m)
		}
		return out
	}
	if err := slogtest.TestHandler(h, results); err != nil {
		t.Fatal(err)
	}
}

func TestRedactConcurrentUse(t *testing.T) {
	var buf lockedBuffer
	l := New(config.LogConfig{Level: "debug", Format: "json", AnonymizeIP: true, HashRoomIDs: true}, &buf)
	shared := l.With("room_id", "room-x").WithGroup("g")
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			for j := 0; j < 100; j++ {
				shared.Info("m", "password", canary, "remote_ip", "203.0.113.9:1234",
					"obj", map[string]any{"token": canary, "i": i}, "err", fmt.Errorf("x %s", "Bearer "+canary))
			}
		}(i)
	}
	wg.Wait()
	if strings.Contains(buf.String(), canary) {
		t.Fatal("canary leaked under concurrency")
	}
}

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// ---- privacy transforms through the handler --------------------------------

func TestRedactHandlerAnonymizesIP(t *testing.T) {
	tests := []struct {
		name string
		val  any
		want string
	}{
		{"v4", "203.0.113.77", "203.0.113.0"},
		{"v4 port", "203.0.113.77:51234", "203.0.113.0"},
		{"v6", "2001:db8:aaaa:bbbb::1", "2001:db8:aaaa::"},
		{"v6 bracket port", "[2001:db8:aaaa:bbbb::1]:443", "2001:db8:aaaa::"},
		{"v4 mapped", "::ffff:203.0.113.77", "203.0.113.0"},
		{"zone", "fe80::1%eth0", "fe80::"},
		{"invalid", "not-an-ip", InvalidIP},
		{"empty", "", InvalidIP},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			for _, format := range []string{"json", "text"} {
				out := capture(t, config.LogConfig{Level: "info", Format: format, AnonymizeIP: true}, func(l *slog.Logger) {
					l.Info("m", "remote_ip", tt.val)
					l.With("client_ip", tt.val).Info("m")
				})
				if strings.Count(out, tt.want) != 2 {
					t.Fatalf("%s: want %q twice in:\n%s", format, tt.want, out)
				}
			}
		})
	}

	t.Run("typed values", func(t *testing.T) {
		out := capture(t, config.LogConfig{Level: "info", Format: "json", AnonymizeIP: true}, func(l *slog.Logger) {
			l.Info("m", "remote_ip", net.ParseIP("198.51.100.200"), slog.Group("g", slog.Any("ip", netip.MustParseAddr("2001:db8:1:2::3"))))
		})
		if !strings.Contains(out, "198.51.100.0") || !strings.Contains(out, "2001:db8:1::") ||
			strings.Contains(out, "198.51.100.200") || strings.Contains(out, "2001:db8:1:2") {
			t.Fatalf("unexpected: %s", out)
		}
	})

	t.Run("disabled", func(t *testing.T) {
		out := capture(t, config.LogConfig{Level: "info", Format: "json"}, func(l *slog.Logger) {
			l.Info("m", "remote_ip", "203.0.113.77")
		})
		if !strings.Contains(out, "203.0.113.77") {
			t.Fatalf("IP must be logged as-is by default: %s", out)
		}
	})
}

func TestRedactHandlerHashesRoomIDs(t *testing.T) {
	const room = "board-meeting-2026"
	hashed := HashRoomID(room)
	for _, format := range []string{"json", "text"} {
		out := capture(t, config.LogConfig{Level: "info", Format: format, HashRoomIDs: true}, func(l *slog.Logger) {
			l.Info("m", "room_id", room)
			l.With("room_id", room).Info("m")
			l.Info("m", slog.Group("hub", slog.String("room_id", room)))
			l.Info("m", "room", room) // not the standard key: untouched
		})
		if strings.Count(out, hashed) != 3 {
			t.Fatalf("%s: want hash %q three times in:\n%s", format, hashed, out)
		}
		if strings.Count(out, room) != 1 {
			t.Fatalf("%s: only the non-standard key may carry the raw id:\n%s", format, out)
		}
	}
	out := capture(t, config.LogConfig{Level: "info", Format: "json"}, func(l *slog.Logger) { l.Info("m", "room_id", room) })
	if !strings.Contains(out, room) {
		t.Fatalf("raw room id expected by default: %s", out)
	}
}

func TestRedactNoPanicOnHostileValues(t *testing.T) {
	deep := map[string]any{}
	cur := deep
	for i := 0; i < 50; i++ {
		next := map[string]any{"password": canary, "n": "Bearer " + canary}
		cur["k"] = next
		cur = next
	}
	var nilMap map[string]any
	var nilSlice []string
	var nilErr *redactErr
	fn := func() {}
	ch := make(chan int)
	vals := []any{deep, nilMap, nilSlice, nilErr, fn, ch, complex(1, 2), uintptr(3), struct{}{}, [0]int{}, make([]any, 3)}
	for _, v := range vals {
		out := capture(t, config.LogConfig{Level: "info", Format: "json"}, func(l *slog.Logger) { l.Info("m", "v", v) })
		if strings.Contains(out, canary) {
			t.Fatalf("leak for %T: %s", v, out)
		}
	}
}
