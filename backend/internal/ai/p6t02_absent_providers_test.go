package ai

import (
	"context"
	"net"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// The compose profiles (ollama, litellm, speaches) start containers that Aedes may list as providers; with the profile off
// the host does not answer. That must not stop the server nor the other providers: the registry does no I/O when it is
// built, and a request to the absent one fails by itself (P6-T02, docker/docker-compose.yml).
func TestP6T02AbsentProviderDoesNotStopTheRegistry(t *testing.T) {
	t02aiNoLeak(t)
	// A port nobody listens on: the service of a profile that is not running.
	dead := func() string {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = l.Close() }()
		return "http://" + l.Addr().String() + "/v1"
	}
	// A tripwire counts the connections opened towards a provider while the registry is built and listed.
	tw, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var dialed atomic.Int32
	go func() {
		for {
			c, err := tw.Accept()
			if err != nil {
				return
			}
			dialed.Add(1)
			_ = c.Close()
		}
	}()
	t.Cleanup(func() { _ = tw.Close() })

	cfg := config.AIConfig{
		Enabled: true, DefaultProvider: "ollama", RequestTimeoutSeconds: 5, MaxStreamSeconds: 10,
		Capabilities: config.AICapabilities{
			Chat:       config.ChatCapability{CapabilityBase: config.CapabilityBase{Enabled: true}},
			Transcribe: config.TranscribeCapability{CapabilityBase: config.CapabilityBase{Enabled: true, Provider: "speaches", Model: "Systran/faster-whisper-small"}},
		},
		Providers: []config.ProviderConfig{
			{ID: "ollama", Name: "Ollama", BaseURL: dead(), DefaultModel: "qwen2.5:3b", Capabilities: []string{"chat", "models"}},
			{ID: "litellm", Name: "LiteLLM", BaseURL: dead(), APIKey: config.Secret(t02aiKey), DefaultModel: "aedes-chat", Capabilities: []string{"chat", "models"}},
			{ID: "speaches", Name: "Speaches", BaseURL: dead(), DefaultModel: "Systran/faster-whisper-small", Capabilities: []string{"transcribe"}},
			{ID: "tripwire", Name: "Tripwire", BaseURL: "http://" + tw.Addr().String() + "/v1", DefaultModel: "m", Capabilities: []string{"chat", "models"}},
		},
	}
	r := NewRegistry(WithRetryClock(newT02aiClock(), func() float64 { return 0 }))
	if err := r.Reload(cfg); err != nil {
		t.Fatalf("a provider whose host does not answer must not make the configuration fail: %v", err)
	}
	t.Cleanup(r.Close)

	pc := r.PublicConfig()
	if !pc.Enabled || len(pc.Providers) != 4 || pc.DefaultProvider == nil || *pc.DefaultProvider != "ollama" {
		t.Fatalf("public config after build: %+v", pc)
	}
	for _, p := range pc.Providers {
		if p.HasServerKey != (p.ID == "litellm") {
			t.Errorf("provider %s: has_server_key = %v", p.ID, p.HasServerKey)
		}
	}
	if n := dialed.Load(); n != 0 {
		t.Fatalf("building and listing the registry opened %d connection(s) to a provider", n)
	}

	// Using the absent provider fails for that request only.
	g := NewGateway(r)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := g.Models(ctx, "ollama"); err == nil {
		t.Fatal("listing the models of an absent provider must fail")
	}
	req := ChatRequest{Messages: []Message{{Role: "user", Content: "ping"}}}
	if _, err := g.Chat(ctx, CapChat, "litellm", req); err == nil {
		t.Fatal("a chat towards an absent provider must fail")
	}
	if got := len(r.Public()); got != 4 {
		t.Fatalf("after the failures the registry lists %d providers, want 4", got)
	}
}
