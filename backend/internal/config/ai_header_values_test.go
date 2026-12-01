package config

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

// P3-T14: the values of ai.byok.default_headers may carry a credential: they redact themselves like a Secret in every
// formatting, logging and encoding path, and still load, validate and are read as the plain map they are.
func TestAIDefaultHeadersAreRedactedEverywhere(t *testing.T) {
	const val = "gateway-token-canary-8c41d2f7"
	h := HeaderValues{"X-Gateway-Token": val, "X-Title": val + "-2"}
	cfg := AIConfig{BYOK: BYOKConfig{DefaultHeaders: h}}
	var logged strings.Builder
	slog.New(slog.NewJSONHandler(&logged, nil)).Info("x", "h", h, "byok", cfg.BYOK, slog.Any("cfg", cfg))
	y, err := yaml.Marshal(cfg.BYOK)
	if err != nil {
		t.Fatal(err)
	}
	j, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	for name, text := range map[string]string{
		"%v": fmt.Sprintf("%v", cfg), "%+v": fmt.Sprintf("%+v", cfg), "%#v": fmt.Sprintf("%#v", cfg), "%s": fmt.Sprint(h),
		"BYOKConfig %+v": fmt.Sprintf("%+v", cfg.BYOK), "json": string(j), "yaml": string(y), "slog": logged.String(),
	} {
		if strings.Contains(text, val) {
			t.Errorf("%s shows a header value: %s", name, text)
		}
	}
	if s := fmt.Sprintf("%v", h); !strings.Contains(s, "X-Gateway-Token") || !strings.Contains(s, redacted) {
		t.Errorf("the names are shown and the values redacted: %s", s)
	}
	// still a plain map for the code that sends the headers
	if h["X-Gateway-Token"] != val || len(h) != 2 {
		t.Fatalf("map access changed: %v", map[string]string(h))
	}
	var back struct {
		H HeaderValues `yaml:"h"`
	}
	if err := yaml.Unmarshal([]byte("h: {X-A: one}\n"), &back); err != nil || back.H["X-A"] != "one" {
		t.Fatalf("decoding: %v %v", back.H, err)
	}
	if HeaderValues(nil).String() != "map[]" {
		t.Errorf("nil map: %q", HeaderValues(nil).String())
	}
}
