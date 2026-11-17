package ai

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

func t02aiCfg(srvURL string) config.AIConfig {
	return config.AIConfig{
		Enabled: true, DefaultProvider: "local", RequestTimeoutSeconds: 5, MaxStreamSeconds: 10,
		Capabilities: config.AICapabilities{
			Chat:       config.ChatCapability{CapabilityBase: config.CapabilityBase{Enabled: true}},
			Translate:  config.TranslateCapability{CapabilityBase: config.CapabilityBase{Enabled: true, Provider: "cloud", Model: "tr-model"}},
			Summarize:  config.SummarizeCapability{CapabilityBase: config.CapabilityBase{Enabled: false}},
			Transcribe: config.TranscribeCapability{CapabilityBase: config.CapabilityBase{Enabled: true, Provider: "cloud", Model: "whisper-1"}},
		},
		Providers: []config.ProviderConfig{
			{ID: "local", Name: "Local", BaseURL: srvURL, DefaultModel: "m1", Models: []string{"m1", "m2"}, Capabilities: []string{"chat", "models"}},
			{ID: "cloud", BaseURL: srvURL + "?api-version=1", APIKey: config.Secret(t02aiKey), DefaultModel: "c1", AllowAnyModel: true,
				ExtraHeaders: map[string]config.Secret{"X-Org-Token": config.Secret(t02aiHeaderSecret)},
				Capabilities: []string{"chat", "translate", "transcribe", "models"}, TokenParam: "max_completion_tokens", MaxTokens: 50},
		},
	}
}

func t02aiRegistry(t *testing.T, cfg config.AIConfig) *Registry {
	t.Helper()
	r := NewRegistry(WithRetryClock(newT02aiClock(), func() float64 { return 0 }))
	if err := r.Reload(cfg); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(r.Close)
	return r
}

func TestRegistryBuildAndPublic(t *testing.T) {
	srv := aitest.New(t)
	r := t02aiRegistry(t, t02aiCfg(srv.URL))
	pub := r.Public()
	if len(pub) != 2 || pub[0].ID != "local" || pub[1].ID != "cloud" {
		t.Fatalf("public = %+v", pub)
	}
	if pub[0].HasServerKey || !pub[1].HasServerKey || pub[1].Name != "cloud" {
		t.Fatalf("flags = %+v", pub)
	}
	if !slices.Equal(pub[1].Capabilities, []Capability{CapChat, CapTranslate, CapTranscribe, CapModels}) || pub[1].Models == nil {
		t.Fatalf("caps/models = %+v", pub[1])
	}
	b, _ := json.Marshal(r.PublicConfig())
	text := string(b)
	for _, bad := range []string{t02aiKey, t02aiHeaderSecret, srv.URL, "127.0.0.1", "api-version", "base_url", "api_key"} {
		if strings.Contains(text, bad) {
			t.Errorf("public JSON carries %q: %s", bad, text)
		}
	}
	var back map[string]any
	_ = json.Unmarshal(b, &back)
	p0 := back["providers"].([]any)[0].(map[string]any)
	keys := []string{}
	for k := range p0 {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	if !slices.Equal(keys, []string{"capabilities", "default_model", "has_server_key", "id", "models", "name"}) {
		t.Fatalf("provider JSON keys = %v", keys)
	}
	if back["default_provider"] != "local" || back["enabled"] != true {
		t.Fatalf("public config = %s", text)
	}
}

func TestRegistryProviderInfoShape(t *testing.T) {
	want := map[string]string{"ID": "id", "Name": "name", "DefaultModel": "default_model", "Models": "models", "HasServerKey": "has_server_key", "Capabilities": "capabilities"}
	typ := reflect.TypeOf(ProviderInfo{})
	if typ.NumField() != len(want) {
		t.Fatalf("ProviderInfo has %d fields, want %d", typ.NumField(), len(want))
	}
	for i := range typ.NumField() {
		f := typ.Field(i)
		if want[f.Name] != f.Tag.Get("json") {
			t.Errorf("field %s tag %q", f.Name, f.Tag.Get("json"))
		}
		low := strings.ToLower(f.Name)
		for _, bad := range []string{"key", "url", "header", "secret"} {
			if strings.Contains(low, bad) && f.Name != "HasServerKey" {
				t.Errorf("field %s looks sensitive", f.Name)
			}
		}
	}
	if reflect.TypeOf(config.Secret("")).Kind() == typ.Field(0).Type.Kind() && typ.Field(0).Type == reflect.TypeOf(config.Secret("")) {
		t.Error("secret type in ProviderInfo")
	}
}

func TestRegistryNoSharedMemory(t *testing.T) {
	srv := aitest.New(t)
	cfg := t02aiCfg(srv.URL)
	r := t02aiRegistry(t, cfg)
	cfg.Providers[0].Models[0] = "mutated"
	cfg.Providers[0].ID = "mutated"
	cfg.Providers[1].ExtraHeaders["X-Org-Token"] = "mutated"
	pub := r.Public()
	pub[0].Models[0] = "x"
	pub[0].Capabilities[0] = "x"
	again := r.Public()
	if again[0].ID != "local" || again[0].Models[0] != "m1" || again[0].Capabilities[0] != CapChat {
		t.Fatalf("registry changed: %+v", again[0])
	}
	p, _ := r.Get("local")
	info := p.Info()
	info.Models[0] = "y"
	if p.Info().Models[0] != "m1" {
		t.Fatal("Info() shares its slice")
	}
	// The cloud provider still sends the original header.
	srv.Script(aitest.Models)
	cp, _ := r.Get("cloud")
	if _, err := cp.Models(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := srv.Requests(aitest.Models)[0].Header.Get("X-Org-Token"); got != t02aiHeaderSecret {
		t.Fatalf("header = %q", got)
	}
}

func TestRegistryDefaultAbsent(t *testing.T) {
	srv := aitest.New(t)
	cfg := t02aiCfg(srv.URL)
	cfg.DefaultProvider = ""
	cfg.Capabilities.Chat.Enabled = false
	cfg.Capabilities.Translate.Provider = "cloud"
	r := t02aiRegistry(t, cfg)
	if r.Default() != nil {
		t.Fatal("Default() not nil")
	}
	b, _ := json.Marshal(r.PublicConfig())
	if !strings.Contains(string(b), `"default_provider":null`) {
		t.Fatalf("json = %s", b)
	}
	if _, _, err := r.Resolve(CapChat, "", ""); protocol.CodeOf(err) != protocol.CodeAICapabilityDisabled {
		t.Fatalf("err = %v", err)
	}
	if _, _, err := r.Resolve(CapModels, "", ""); protocol.CodeOf(err) != protocol.CodeAIProviderUnknown {
		t.Fatalf("no default: err = %v", err)
	}
	if p, _, err := r.Resolve(CapModels, "local", ""); err != nil || p == nil {
		t.Fatal(err)
	}
	// An empty registry too.
	e := NewRegistry()
	defer e.Close()
	if e.Default() != nil || e.Enabled() || len(e.Public()) != 0 {
		t.Fatal("empty registry not empty")
	}
}

func TestRegistryDisabled(t *testing.T) {
	srv := aitest.New(t)
	cfg := t02aiCfg(srv.URL)
	cfg.Enabled = false
	r := t02aiRegistry(t, cfg)
	if r.Enabled() || len(r.Public()) != 0 || r.Default() != nil {
		t.Fatal("disabled registry exposes providers")
	}
	if _, ok := r.Get("local"); ok {
		t.Fatal("Get found a provider")
	}
	if _, _, err := r.Resolve(CapChat, "", ""); protocol.CodeOf(err) != protocol.CodeAIDisabled {
		t.Fatalf("err = %v", err)
	}
}

func TestRegistryResolve(t *testing.T) {
	srv := aitest.New(t)
	r := t02aiRegistry(t, t02aiCfg(srv.URL))
	tests := []struct {
		name        string
		c           Capability
		prov, model string
		wantProv    string
		wantModel   string
		wantCode    protocol.ErrorCode
	}{
		{"chat default", CapChat, "", "", "local", "m1", ""},
		{"translate override", CapTranslate, "", "", "cloud", "tr-model", ""},
		{"transcribe override", CapTranscribe, "", "", "cloud", "whisper-1", ""},
		{"explicit provider", CapChat, "cloud", "", "cloud", "c1", ""},
		{"allowlisted model", CapChat, "local", "m2", "local", "m2", ""},
		{"model outside allowlist", CapChat, "local", "zzz", "", "", protocol.CodeAIModelNotAllowed},
		{"any model", CapChat, "cloud", "whatever", "cloud", "whatever", ""},
		{"summarize disabled", CapSummarize, "", "", "", "", protocol.CodeAICapabilityDisabled},
		{"unknown capability", "bogus", "", "", "", "", protocol.CodeAICapabilityDisabled},
		{"unknown provider", CapChat, "nope", "", "", "", protocol.CodeAIProviderUnknown},
		{"provider lacks capability", CapTranslate, "local", "", "", "", protocol.CodeAIProviderUnknown},
		{"custom is not a server provider", CapChat, "custom", "", "", "", protocol.CodeAIProviderUnknown},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			p, model, err := r.Resolve(tc.c, tc.prov, tc.model)
			if tc.wantCode != "" {
				if protocol.CodeOf(err) != tc.wantCode {
					t.Fatalf("err = %v", err)
				}
				return
			}
			if err != nil || p.Info().ID != tc.wantProv || model != tc.wantModel {
				t.Fatalf("got %v %q %v", p, model, err)
			}
		})
	}
}

func TestRegistryReloadIsAtomicUnderConcurrentReaders(t *testing.T) {
	srv := aitest.New(t)
	first := t02aiCfg(srv.URL)
	first.Providers[0].DefaultModel, first.Providers[1].DefaultModel = "g0", "g0"
	r := t02aiRegistry(t, first)
	var stop atomic.Bool
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for !stop.Load() {
				pub := r.Public()
				// Both providers of one snapshot carry the same generation tag.
				if len(pub) != 2 || strings.TrimPrefix(pub[0].DefaultModel, "g") != strings.TrimPrefix(pub[1].DefaultModel, "g") {
					t.Errorf("torn snapshot: %+v", pub)
					return
				}
				_ = r.Default()
				_, _, _ = r.Resolve(CapChat, "", "")
			}
		}()
	}
	for i := range 40 {
		cfg := t02aiCfg(srv.URL)
		tag := "g" + string(rune('a'+i%26))
		cfg.Providers[0].DefaultModel, cfg.Providers[1].DefaultModel = tag+"", tag+""
		cfg.Providers[0].Models = nil
		if err := r.Reload(cfg); err != nil {
			t.Fatal(err)
		}
	}
	stop.Store(true)
	wg.Wait()
}

func TestRegistryApplyOnlyWhenAIChanged(t *testing.T) {
	srv := aitest.New(t)
	r := NewRegistry()
	defer r.Close()
	cfg := &config.Config{AI: t02aiCfg(srv.URL)}
	if did, err := r.Apply(&config.Snapshot{Config: cfg, AIChanged: false}); err != nil || !did {
		t.Fatalf("first snapshot must always build: %v %v", did, err)
	}
	first := r.snap.Load()
	if did, err := r.Apply(&config.Snapshot{Config: cfg, AIChanged: false}); err != nil || did || r.snap.Load() != first {
		t.Fatalf("unchanged snapshot rebuilt: %v %v", did, err)
	}
	if did, err := r.Apply(&config.Snapshot{Config: cfg, AIChanged: true}); err != nil || !did || r.snap.Load() == first {
		t.Fatalf("changed snapshot not rebuilt: %v %v", did, err)
	}
	if _, err := r.Apply(nil); err == nil {
		t.Fatal("nil snapshot accepted")
	}
}

func TestRegistryReloadFailureKeepsPrevious(t *testing.T) {
	srv := aitest.New(t)
	r := t02aiRegistry(t, t02aiCfg(srv.URL))
	bad := t02aiCfg(srv.URL)
	bad.Providers[0].TLS.CAFile = filepath.Join(t.TempDir(), "secret-dir-name", "ca.pem")
	err := r.Reload(bad)
	if err == nil || strings.Contains(err.Error(), "secret-dir-name") {
		t.Fatalf("err = %v", err)
	}
	if len(r.Public()) != 2 {
		t.Fatal("previous snapshot lost")
	}
	empty := filepath.Join(t.TempDir(), "ca.pem")
	_ = os.WriteFile(empty, []byte("not a cert"), 0o600)
	bad.Providers[0].TLS.CAFile = empty
	if r.Reload(bad) == nil {
		t.Fatal("garbage CA accepted")
	}
	bad = t02aiCfg("ftp://nope")
	if r.Reload(bad) == nil {
		t.Fatal("bad base url accepted")
	}
}

func TestRegistryRetiredClientsAreClosedAfterTheGracePeriod(t *testing.T) {
	t02aiNoLeak(t)
	srv := aitest.New(t)
	r := NewRegistry(WithRetireDelay(30 * time.Millisecond))
	if err := r.Reload(t02aiCfg(srv.URL)); err != nil {
		t.Fatal(err)
	}
	old := r.snap.Load().providers["local"].client
	if err := r.Reload(t02aiCfg(srv.URL)); err != nil {
		t.Fatal(err)
	}
	if old.ctx.Err() != nil {
		t.Fatal("old client closed at once: in-flight streams would break")
	}
	deadline := time.Now().Add(2 * time.Second)
	for old.ctx.Err() == nil {
		if time.Now().After(deadline) {
			t.Fatal("old client never closed")
		}
		time.Sleep(5 * time.Millisecond)
	}
	r.Close()
	r.Close()
	if r.Reload(t02aiCfg(srv.URL)) == nil {
		t.Fatal("Reload after Close")
	}
}

func TestRegistryWatchFollowsLiveAndStops(t *testing.T) {
	t02aiNoLeak(t)
	srv := aitest.New(t)
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	env := []string{"AEDES_AUTH_SECRET=" + hex.EncodeToString(b)}
	path := filepath.Join(t.TempDir(), "config.yaml")
	write := func(model string) {
		y := "server:\n  listen: \":3000\"\nai:\n  enabled: true\n  default_provider: a\n  providers:\n    - {id: a, base_url: \"" + srv.URL + "\", default_model: " + model + "}\n"
		if err := os.WriteFile(path, []byte(y), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("m1")
	live, _, err := config.NewLive(path, env, config.Flags{})
	if err != nil {
		t.Fatal(err)
	}
	r := NewRegistry()
	if err := r.Watch(context.Background(), live); err != nil {
		t.Fatal(err)
	}
	if r.Default().Info().DefaultModel != "m1" {
		t.Fatal("initial snapshot not applied")
	}
	write("m2")
	if _, err := live.Reload(context.Background()); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for r.Default().Info().DefaultModel != "m2" {
		if time.Now().After(deadline) {
			t.Fatal("reload not applied")
		}
		time.Sleep(5 * time.Millisecond)
	}
	// A reload that changes nothing in ai does not rebuild.
	cur := r.snap.Load()
	if _, err := live.Reload(context.Background()); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	if r.snap.Load() != cur {
		t.Fatal("rebuilt although ai did not change")
	}
	r.Close() // waits for the watcher
}

func TestRegistryGatewayEndToEnd(t *testing.T) {
	t02aiNoLeak(t)
	srv := aitest.New(t, aitest.WithReply("hi there"))
	r := t02aiRegistry(t, t02aiCfg(srv.URL))
	g := NewGateway(r)
	if g.Registry() != r || len(g.Public().Providers) != 2 {
		t.Fatal("facade")
	}
	req := ChatRequest{Messages: []Message{{Role: "user", Content: "q"}}}
	resp, err := g.Chat(context.Background(), CapChat, "cloud", req)
	if err != nil || resp.Text != "hi there" {
		t.Fatalf("%+v %v", resp, err)
	}
	rec := srv.Requests(aitest.Chat)[0]
	body := rec.JSON()
	if body["model"] != "c1" || body["max_completion_tokens"] != float64(50) || rec.RawQuery != "api-version=1" ||
		rec.Header.Get("Authorization") != "Bearer "+t02aiKey {
		t.Fatalf("upstream request: %v %q", body, rec.RawQuery)
	}
	if _, err := g.Chat(context.Background(), CapModels, "", req); !errors.Is(err, ErrInvalidRequest) {
		t.Fatalf("err = %v", err)
	}
	if _, err := g.Chat(context.Background(), CapChat, "local", ChatRequest{Messages: req.Messages, Params: GenParams{Model: "zzz"}}); protocol.CodeOf(err) != protocol.CodeAIModelNotAllowed {
		t.Fatalf("err = %v", err)
	}
	ms, err := g.Models(context.Background(), "local")
	if err != nil || len(ms) != 2 {
		t.Fatalf("%v %v", ms, err)
	}
	tr, err := g.Transcribe(context.Background(), "", TranscribeRequest{Audio: strings.NewReader("abc"), Size: 3, MIMEType: "audio/wav"})
	if err != nil || tr.Text != "hello world" {
		t.Fatalf("%+v %v", tr, err)
	}
	if got := srv.Requests(aitest.Transcribe)[0].Multipart.Fields["model"]; got != "whisper-1" {
		t.Fatalf("model = %q", got)
	}
	// The local provider does not offer transcribe: the provider itself refuses.
	lp, _ := r.Get("local")
	if _, err := lp.Transcribe(context.Background(), TranscribeRequest{}); protocol.CodeOf(err) != protocol.CodeAICapabilityDisabled {
		t.Fatalf("err = %v", err)
	}
}

func TestRegistryApplyRetriesAfterAFailedRebuild(t *testing.T) {
	srv := aitest.New(t)
	r := NewRegistry()
	defer r.Close()
	good := &config.Config{AI: t02aiCfg(srv.URL)}
	if _, err := r.Apply(&config.Snapshot{Config: good, AIChanged: true}); err != nil {
		t.Fatal(err)
	}
	bad := t02aiCfg(srv.URL)
	bad.Providers[0].DefaultModel = "m-new"
	bad.Providers[0].TLS.CAFile = filepath.Join(t.TempDir(), "missing.pem")
	if _, err := r.Apply(&config.Snapshot{Config: &config.Config{AI: bad}, AIChanged: true}); err == nil {
		t.Fatal("rebuild should fail")
	}
	// Reload N+1: the file is fixed but says AIChanged=false against N (which never applied).
	fixed := t02aiCfg(srv.URL)
	fixed.Providers[0].DefaultModel = "m-new"
	did, err := r.Apply(&config.Snapshot{Config: &config.Config{AI: fixed}, AIChanged: false})
	if err != nil || !did || r.Default().Info().DefaultModel != "m-new" {
		t.Fatalf("did=%v err=%v: the registry stayed on the old configuration", did, err)
	}
	if did, _ := r.Apply(&config.Snapshot{Config: &config.Config{AI: fixed}, AIChanged: false}); did {
		t.Fatal("rebuilt again without need")
	}
}
