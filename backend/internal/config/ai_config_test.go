package config

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const aiBaseYAML = `ai:
  enabled: true
  default_provider: local-ollama
  providers:
    - id: local-ollama
      name: Ollama
      base_url: "http://127.0.0.1:11434/v1"
      default_model: qwen
      models: [qwen]
      capabilities: [chat, translate, summarize, models]
    - id: openrouter
      name: OpenRouter
      base_url: "https://openrouter.ai/api/v1"
      api_key: "from-file-not-set"
      default_model: a/b
      models: [a/b, c/d]
      extra_headers: {X-Title: Old}
    - id: litellm-gateway
      name: LiteLLM
      base_url: "https://llm-proxy.internal.local/v1"
      default_model: gpt-4o-mini
      capabilities: [chat, translate, summarize, models]
`

func loadAIBase(t *testing.T, env ...string) (*Config, []Warning, error) {
	t.Helper()
	return Load(writeFile(t, "ai.yaml", aiBaseYAML), append(env, secretEnv(t)))
}

func TestAIConfigAnalisiExampleLoadsUnchanged(t *testing.T) {
	path := filepath.Join("testdata", "ai_analisi.yaml")
	cfg, warns := mustLoad(t, path, secretEnv(t))
	a := cfg.AI
	if !a.Enabled || a.DefaultProvider != "local-ollama" || a.RequestTimeoutSeconds != 60 || a.MaxContextMessages != 20 {
		t.Fatalf("top-level keys changed meaning: %+v", a)
	}
	// allow_user_custom_providers is the alias of byok.enabled (V7).
	if !a.BYOK.IsEnabled() || a.AllowUserCustomProviders == nil || !*a.AllowUserCustomProviders {
		t.Fatalf("the alias did not switch BYOK on")
	}
	if len(a.Providers) != 3 {
		t.Fatalf("providers = %d", len(a.Providers))
	}
	p0 := a.Providers[0]
	if p0.ID != "local-ollama" || p0.Name != "Ollama Locale" || p0.BaseURL != "http://127.0.0.1:11434/v1" || p0.APIKey.Reveal() != "ollama" ||
		p0.DefaultModel != "qwen2.5:14b" || !reflect.DeepEqual(p0.Models, []string{"qwen2.5:14b", "llama3.3:70b", "gemma2:9b"}) ||
		!strings.HasPrefix(p0.SystemPrompt, "Sei un assistente tecnico") || len(p0.ExtraHeaders) != 0 {
		t.Fatalf("provider 0 changed: %+v", p0)
	}
	if h := a.Providers[1].ExtraHeaders["X-Source-App"]; h.Reveal() != "mirotalk-go" {
		t.Fatalf("extra header lost: %v", a.Providers[1].ExtraHeaders)
	}
	if h := a.Providers[2].ExtraHeaders; h["HTTP-Referer"].Reveal() != "https://meet.example.com" || h["X-Title"].Reveal() != "MiroTalk Go" {
		t.Fatalf("extra headers lost: %v", h)
	}
	for _, p := range a.Providers { // the capabilities default makes the example work as written
		if !reflect.DeepEqual(p.Capabilities, []string{"chat", "summarize", "models"}) {
			t.Errorf("%s capabilities = %v", p.ID, p.Capabilities)
		}
	}
	// ${VAR} without a value is a WARN, not an error (V6).
	if !hasWarning(warns, LevelWarn, "ai.providers[1].api_key", "LITELLM_API_KEY") || !hasWarning(warns, LevelWarn, "ai.providers[2].api_key", "OPENROUTER_API_KEY") {
		t.Errorf("no warning for the unset keys: %v", warns)
	}
	// With the variables set the keys are filled in and nothing is reported.
	litellm, router := "lk-"+randHex(t, 6), "ok-"+randHex(t, 6)
	cfg, warns = mustLoad(t, path, secretEnv(t), "LITELLM_API_KEY="+litellm, "OPENROUTER_API_KEY="+router)
	if cfg.AI.Providers[1].APIKey.Reveal() != litellm || cfg.AI.Providers[2].APIKey.Reveal() != router {
		t.Fatal("${VAR} keys not expanded")
	}
	for _, w := range warns {
		if strings.Contains(w.Key, "api_key") && w.Level == LevelWarn {
			t.Errorf("unexpected warning %s", w)
		}
		if strings.Contains(w.String(), litellm) || strings.Contains(w.String(), router) {
			t.Errorf("warning leaks a key: %s", w)
		}
	}
}

func TestAIConfigReferenceBlockLoadsAtItsDocumentedValues(t *testing.T) {
	cfg, _ := mustLoad(t, filepath.Join("testdata", "ai_full.yaml"), secretEnv(t), "LITELLM_API_KEY=l-"+randHex(t, 6), "OPENROUTER_API_KEY=o-"+randHex(t, 6))
	a := cfg.AI
	hf := a.Capabilities.Transcribe.HallucinationFilter
	checks := map[string]struct{ got, want any }{
		"enabled":                    {a.Enabled, true},
		"byok.enabled":               {a.BYOK.IsEnabled(), false},
		"byok.deny_private_networks": {a.BYOK.DenyPrivate(), true},
		"byok.allowed_ports":         {a.BYOK.AllowedPorts, []int{443}},
		"byok.default_headers":       {map[string]string(a.BYOK.DefaultHeaders), map[string]string{"X-Title": "Aedes"}},
		"max_stream_seconds":         {a.MaxStreamSeconds, 300},
		"expose_upstream_errors":     {a.ExposeUpstreamErrors, "byok_only"},
		"per_peer":                   {a.RateLimits.PerPeer, Bucket{Rate: 6, Burst: 3, ConcurrentStreams: 2}},
		"per_room":                   {a.RateLimits.PerRoom, Bucket{Rate: 60, Burst: 10, ConcurrentStreams: 4, MaxOutputTokensPerHour: 200000}},
		"chat":                       {a.Capabilities.Chat, ChatCapability{CapabilityBase: CapabilityBase{Enabled: true}, AllowBroadcast: true, RoomContext: "ai_thread", MaxExcerptMessages: 20}},
		"translate.enabled":          {a.Capabilities.Translate.Enabled, false},
		"transcribe.model":           {a.Capabilities.Transcribe.Model, "whisper-1"},
		"transcribe.filter":          {hf, HallucinationFilter{Enabled: true, Phrases: []string{}, NoSpeechProbThreshold: 0.6, AvgLogprobThreshold: -0.4}},
		"summarize":                  {a.Capabilities.Summarize.MaxChunks, 4},
		"providers":                  {len(a.Providers), 4},
	}
	for name, c := range checks {
		if !reflect.DeepEqual(c.got, c.want) {
			t.Errorf("%s = %#v, want %#v", name, c.got, c.want)
		}
	}
	ollama := a.Providers[0]
	if ollama.Timeout.Std() != 60*time.Second || *ollama.Temperature != 0.2 || *ollama.TopP != 1.0 || ollama.TokenParam != "max_tokens" ||
		ollama.MaxTokens != 1000 || !reflect.DeepEqual(ollama.Capabilities, []string{"chat", "translate", "summarize", "models"}) ||
		ollama.TLS.InsecureSkipVerify || ollama.AllowAnyModel {
		t.Fatalf("ollama: %+v", ollama)
	}
	if sp := a.Providers[3]; sp.ID != "speaches" || !reflect.DeepEqual(sp.Capabilities, []string{"transcribe"}) || sp.BaseURL != "http://speaches:8000/v1" {
		t.Fatalf("speaches: %+v", sp)
	}
}

func TestAIConfigDockerExampleDocumentsTheDefaults(t *testing.T) {
	path := filepath.Join("..", "..", "..", "docker", "config.example.yaml")
	if _, err := os.Stat(path); err != nil {
		t.Skipf("example config not present: %v", err)
	}
	example, _ := mustLoad(t, path, secretEnv(t), "AEDES_TURN_SECRET="+randHex(t, 32))
	bare, _ := mustLoad(t, "", secretEnv(t))
	if !reflect.DeepEqual(example.AI, bare.AI) {
		t.Fatalf("the ai: block of docker/config.example.yaml changes a default:\nexample: %+v\ndefault: %+v", example.AI, bare.AI)
	}
	raw, err := os.ReadFile(path) // #nosec G304 -- fixed test path
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"default_provider", "byok:", "rate_limits:", "capabilities:", "providers:", "api_key_file", "AEDES_AI_PROVIDERS_"} {
		if !strings.Contains(string(raw), want) {
			t.Errorf("the example does not document %s", want)
		}
	}
}

func TestAIConfigKeysAreCheckedWithTheirFullPath(t *testing.T) {
	p := writeFile(t, "c.yaml", `ai:
  enabled: false
  capabilities:
    chat: {enabld: true, enabled: true}
    transcribe: {hallucination_filter: {phrasez: []}}
  providers:
    - {id: a, base_urll: "https://x.example.com", base_url: "https://x.example.com", default_model: m}
  byok: {allow_htp: true}
`)
	_, _, err := Load(p, []string{secretEnv(t)})
	if err == nil {
		t.Fatal("unknown keys accepted")
	}
	for _, want := range []string{
		"ai.capabilities.chat.enabld: unknown key", "ai.capabilities.transcribe.hallucination_filter.phrasez: unknown key",
		"ai.providers[0].base_urll: unknown key", "ai.byok.allow_htp: unknown key",
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("missing %q in:\n%v", want, err)
		}
	}
	if strings.Contains(err.Error(), "ai.capabilities.chat.enabled: unknown") {
		t.Error("the inline capability keys (enabled/provider/model) are rejected")
	}
}

func TestAIConfigInlineCapabilityKeysLoad(t *testing.T) {
	p := writeFile(t, "c.yaml", `ai:
  enabled: false
  capabilities:
    translate: {enabled: true, provider: p, model: m1, max_chars: 500, languages: [en, it]}
    transcribe: {enabled: true, provider: s, model: whisper-x}
    summarize: {provider: p, model: m2}
`)
	cfg, _, err := Load(p, []string{secretEnv(t)})
	// The file alone is not a valid enabled gateway; with ai.enabled false only syntax and ranges matter.
	if err != nil {
		t.Fatal(err)
	}
	c := cfg.AI.Capabilities
	if !c.Translate.Enabled || c.Translate.Provider != "p" || c.Translate.Model != "m1" || c.Translate.MaxChars != 500 ||
		!reflect.DeepEqual(c.Translate.Languages, []string{"en", "it"}) || c.Transcribe.Provider != "s" || c.Summarize.Model != "m2" {
		t.Fatalf("%+v", c)
	}
}

func TestAIConfigEnvOverrides(t *testing.T) {
	prov := func(c *Config, id string) ProviderConfig { p, _ := c.AI.Provider(id); return p }
	cases := []struct {
		env  string
		val  string
		get  func(*Config) any
		want any
	}{
		{"AEDES_AI_ENABLED", "false", func(c *Config) any { return c.AI.Enabled }, false},
		{"AEDES_AI_DEFAULT_PROVIDER", "litellm-gateway", func(c *Config) any { return c.AI.DefaultProvider }, "litellm-gateway"},
		{"AEDES_AI_REQUEST_TIMEOUT_SECONDS", "90", func(c *Config) any { return c.AI.RequestTimeoutSeconds }, 90},
		{"AEDES_AI_MAX_CONTEXT_MESSAGES", "5", func(c *Config) any { return c.AI.MaxContextMessages }, 5},
		{"AEDES_AI_EXPOSE_UPSTREAM_ERRORS", "all", func(c *Config) any { return c.AI.ExposeUpstreamErrors }, "all"},
		{"AEDES_AI_HOT_RELOAD", "yes", func(c *Config) any { return c.AI.HotReload }, true},
		{"AEDES_AI_BYOK_ENABLED", "true", func(c *Config) any { return [2]bool{c.AI.BYOK.IsEnabled(), *c.AI.AllowUserCustomProviders} }, [2]bool{true, true}},
		{"AEDES_AI_ALLOW_USER_CUSTOM_PROVIDERS", "1", func(c *Config) any { return [2]bool{c.AI.BYOK.IsEnabled(), *c.AI.AllowUserCustomProviders} }, [2]bool{true, true}},
		{"AEDES_AI_BYOK_DENY_PRIVATE_NETWORKS", "false", func(c *Config) any { return c.AI.BYOK.DenyPrivate() }, false},
		{"AEDES_AI_BYOK_ALLOW_HTTP", "true", func(c *Config) any { return c.AI.BYOK.AllowedPorts }, []int{443, 80}},
		{"AEDES_AI_BYOK_ALLOWED_PORTS", "443, 8443", func(c *Config) any { return c.AI.BYOK.AllowedPorts }, []int{443, 8443}},
		{"AEDES_AI_BYOK_ALLOWED_BASE_URL_PATTERNS", "https://api.openai.com/v1, https://*.groq.com/openai/v1",
			func(c *Config) any { return c.AI.BYOK.AllowedBaseURLPatterns }, []string{"https://api.openai.com/v1", "https://*.groq.com/openai/v1"}},
		{"AEDES_AI_BYOK_MODELS_PROBE", "false", func(c *Config) any { return c.AI.BYOK.ProbeModels() }, false},
		{"AEDES_AI_BYOK_DEFAULT_HEADERS_X_TITLE", "Aedes", func(c *Config) any { return map[string]string(c.AI.BYOK.DefaultHeaders) }, map[string]string{"X-Title": "Aedes"}},
		{"AEDES_AI_RATE_LIMITS_PER_PEER_RATE", "12.5", func(c *Config) any { return c.AI.RateLimits.PerPeer.Rate }, 12.5},
		{"AEDES_AI_RATE_LIMITS_PER_ROOM_MAX_OUTPUT_TOKENS_PER_HOUR", "1000", func(c *Config) any { return c.AI.RateLimits.PerRoom.MaxOutputTokensPerHour }, 1000},
		{"AEDES_AI_CAPABILITIES_TRANSLATE_ENABLED", "true", func(c *Config) any { return c.AI.Capabilities.Translate.Enabled }, true},
		{"AEDES_AI_CAPABILITIES_TRANSLATE_LANGUAGES", "en,it", func(c *Config) any { return c.AI.Capabilities.Translate.Languages }, []string{"en", "it"}},
		{"AEDES_AI_CAPABILITIES_TRANSCRIBE_MAX_AUDIO_BYTES", "1048576", func(c *Config) any { return c.AI.Capabilities.Transcribe.MaxAudioBytes }, int64(1048576)},
		{"AEDES_AI_CAPABILITIES_TRANSCRIBE_HALLUCINATION_FILTER_ENABLED", "false", func(c *Config) any { return c.AI.Capabilities.Transcribe.HallucinationFilter.Enabled }, false},
		{"AEDES_AI_CAPABILITIES_CHAT_MAX_EXCERPT_MESSAGES", "10", func(c *Config) any { return c.AI.Capabilities.Chat.MaxExcerptMessages }, 10},
		{"AEDES_AI_CAPABILITIES_CHAT_ROOM_CONTEXT", "none", func(c *Config) any { return c.AI.Capabilities.Chat.RoomContext }, "none"},
		// per provider, addressed by id
		{"AEDES_AI_PROVIDERS_OPENROUTER_DEFAULT_MODEL", "c/d", func(c *Config) any { return prov(c, "openrouter").DefaultModel }, "c/d"},
		{"AEDES_AI_PROVIDERS_LITELLM_GATEWAY_BASE_URL", "https://other.example.com/v1/", func(c *Config) any { return prov(c, "litellm-gateway").BaseURL }, "https://other.example.com/v1"},
		{"AEDES_AI_PROVIDERS_OPENROUTER_MODELS", "a/b,c/d", func(c *Config) any { return prov(c, "openrouter").Models }, []string{"a/b", "c/d"}},
		{"AEDES_AI_PROVIDERS_OPENROUTER_NAME", "Router", func(c *Config) any { return prov(c, "openrouter").Name }, "Router"},
		{"AEDES_AI_PROVIDERS_OPENROUTER_SYSTEM_PROMPT", "Be brief.", func(c *Config) any { return prov(c, "openrouter").SystemPrompt }, "Be brief."},
		{"AEDES_AI_PROVIDERS_OPENROUTER_TIMEOUT", "45s", func(c *Config) any { return prov(c, "openrouter").Timeout.Std() }, 45 * time.Second},
		{"AEDES_AI_PROVIDERS_OPENROUTER_TIMEOUT", "30", func(c *Config) any { return prov(c, "openrouter").Timeout.Std() }, 30 * time.Second},
		{"AEDES_AI_PROVIDERS_OPENROUTER_MAX_TOKENS", "256", func(c *Config) any { return prov(c, "openrouter").MaxTokens }, 256},
		{"AEDES_AI_PROVIDERS_OPENROUTER_TEMPERATURE", "0.5", func(c *Config) any { return *prov(c, "openrouter").Temperature }, 0.5},
		{"AEDES_AI_PROVIDERS_OPENROUTER_TOP_P", "0.9", func(c *Config) any { return *prov(c, "openrouter").TopP }, 0.9},
		{"AEDES_AI_PROVIDERS_OPENROUTER_REASONING_EFFORT", "low", func(c *Config) any { return prov(c, "openrouter").ReasoningEffort }, "low"},
		{"AEDES_AI_PROVIDERS_OPENROUTER_TOKEN_PARAM", "max_completion_tokens", func(c *Config) any { return prov(c, "openrouter").TokenParam }, "max_completion_tokens"},
		{"AEDES_AI_PROVIDERS_OPENROUTER_ALLOW_ANY_MODEL", "true", func(c *Config) any { return prov(c, "openrouter").AllowAnyModel }, true},
		{"AEDES_AI_PROVIDERS_OPENROUTER_CAPABILITIES", "chat,models", func(c *Config) any { return prov(c, "openrouter").Capabilities }, []string{"chat", "models"}},
		{"AEDES_AI_PROVIDERS_OPENROUTER_TLS_CA_FILE", "/etc/ca.pem", func(c *Config) any { return prov(c, "openrouter").TLS.CAFile }, "/etc/ca.pem"},
		{"AEDES_AI_PROVIDERS_OPENROUTER_TLS_INSECURE_SKIP_VERIFY", "true", func(c *Config) any { return prov(c, "openrouter").TLS.InsecureSkipVerify }, true},
		{"AEDES_AI_PROVIDERS_OPENROUTER_EXTRA_HEADERS_X_TITLE", "Aedes", func(c *Config) any { return prov(c, "openrouter").ExtraHeaders["X-Title"].Reveal() }, "Aedes"},
		{"AEDES_AI_PROVIDERS_OPENROUTER_EXTRA_HEADERS_HTTP_REFERER", "https://meet.example.com", func(c *Config) any { return prov(c, "openrouter").ExtraHeaders["Http-Referer"].Reveal() }, "https://meet.example.com"},
	}
	for _, tc := range cases {
		t.Run(tc.env+"="+tc.val, func(t *testing.T) {
			cfg, _, err := loadAIBase(t, tc.env+"="+tc.val)
			if err != nil {
				t.Fatal(err)
			}
			if got := tc.get(cfg); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("got %#v, want %#v", got, tc.want)
			}
		})
	}
}

func TestAIConfigEnvAPIKeys(t *testing.T) {
	key := "sk-" + randHex(t, 8)
	file := writeFile(t, "k", key+"\n")
	t.Run("value", func(t *testing.T) {
		cfg, warns, err := loadAIBase(t, "AEDES_AI_PROVIDERS_OPENROUTER_API_KEY="+key)
		if err != nil {
			t.Fatal(err)
		}
		if p, _ := cfg.AI.Provider("openrouter"); p.APIKey.Reveal() != key {
			t.Fatal("key not set")
		}
		if !hasWarning(warns, LevelInfo, "ai.providers.openrouter.api_key", "set from environment") {
			t.Errorf("no INFO for the key: %v", warns)
		}
		for _, w := range warns {
			if strings.Contains(w.String(), key) {
				t.Errorf("warning leaks the key: %s", w)
			}
		}
	})
	t.Run("_FILE", func(t *testing.T) {
		cfg, warns, err := loadAIBase(t, "AEDES_AI_PROVIDERS_OPENROUTER_API_KEY_FILE="+file)
		if err != nil {
			t.Fatal(err)
		}
		if p, _ := cfg.AI.Provider("openrouter"); p.APIKey.Reveal() != key {
			t.Fatal("key not read from the file")
		}
		if !hasWarning(warns, LevelInfo, "ai.providers.openrouter.api_key", "set from environment") {
			t.Errorf("no INFO for the key: %v", warns)
		}
		for _, w := range warns {
			if w.Level == LevelWarn && strings.Contains(w.Key, "AI_PROVIDERS") {
				t.Errorf("a known variable was reported as unknown: %s", w)
			}
		}
	})
	t.Run("both forms are an error that names the variable, not the value", func(t *testing.T) {
		_, _, err := loadAIBase(t, "AEDES_AI_PROVIDERS_OPENROUTER_API_KEY="+key, "AEDES_AI_PROVIDERS_OPENROUTER_API_KEY_FILE="+file)
		if err == nil || !strings.Contains(err.Error(), "AEDES_AI_PROVIDERS_OPENROUTER_API_KEY") || strings.Contains(err.Error(), key) {
			t.Fatalf("%v", err)
		}
	})
	t.Run("the override replaces api_key_file of the file", func(t *testing.T) {
		yml := writeFile(t, "c.yaml", strings.Replace(aiBaseYAML, `api_key: "from-file-not-set"`, "api_key_file: /does/not/exist", 1))
		cfg, _, err := Load(yml, []string{"AEDES_AI_PROVIDERS_OPENROUTER_API_KEY=" + key, secretEnv(t)})
		if err != nil {
			t.Fatalf("an overridden api_key_file must not be read: %v", err)
		}
		if p, _ := cfg.AI.Provider("openrouter"); p.APIKey.Reveal() != key || p.APIKeyFile != "" {
			t.Fatalf("%+v", p)
		}
	})
	t.Run("empty value does not clear the file's key", func(t *testing.T) {
		cfg, _, err := loadAIBase(t, "AEDES_AI_PROVIDERS_OPENROUTER_API_KEY=")
		if err != nil {
			t.Fatal(err)
		}
		if p, _ := cfg.AI.Provider("openrouter"); p.APIKey.Reveal() != "from-file-not-set" {
			t.Fatal("empty override cleared the key")
		}
	})
}

func TestAIConfigEnvCannotCreateProviders(t *testing.T) {
	_, _, err := loadAIBase(t, "AEDES_AI_PROVIDERS_FOO_API_KEY=x-"+randHex(t, 6))
	want := `ai.providers: env override AEDES_AI_PROVIDERS_FOO_API_KEY references unknown provider "foo"`
	if err == nil || !strings.Contains(err.Error(), want) {
		t.Fatalf("want %q, got %v", want, err)
	}
	// Even with no providers at all, and for a hyphenated id.
	_, _, err = Load("", []string{"AEDES_AI_PROVIDERS_MY_NEW_ONE_BASE_URL=https://x.example.com", secretEnv(t)})
	if err == nil || !strings.Contains(err.Error(), `unknown provider "my-new-one"`) {
		t.Fatalf("got %v", err)
	}
}

func TestAIConfigEnvProviderIDsMapInjectively(t *testing.T) {
	yml := writeFile(t, "c.yaml", `ai:
  enabled: false
  providers:
    - {id: local, base_url: "http://a.example.com", default_model: m}
    - {id: local-ollama, base_url: "http://b.example.com", default_model: m}
    - {id: openrouter, base_url: "http://c.example.com", default_model: m}
`)
	cfg, _ := mustLoad(t, yml, secretEnv(t),
		"AEDES_AI_PROVIDERS_LOCAL_DEFAULT_MODEL=for-local",
		"AEDES_AI_PROVIDERS_LOCAL_OLLAMA_DEFAULT_MODEL=for-ollama",
		"AEDES_AI_PROVIDERS_LOCAL_OLLAMA_MAX_TOKENS=11")
	got := map[string]string{}
	for _, p := range cfg.AI.Providers {
		got[p.ID] = p.DefaultModel
	}
	if got["local"] != "for-local" || got["local-ollama"] != "for-ollama" || got["openrouter"] != "m" {
		t.Fatalf("%v", got)
	}
	if p, _ := cfg.AI.Provider("local-ollama"); p.MaxTokens != 11 {
		t.Fatalf("%+v", p)
	}
}

func TestAIConfigEnvErrorsNameTheVariableNotTheValue(t *testing.T) {
	for _, tc := range []struct{ name, val string }{
		{"AEDES_AI_PROVIDERS_OPENROUTER_MAX_TOKENS", "many-SENTINEL"},
		{"AEDES_AI_PROVIDERS_OPENROUTER_TEMPERATURE", "warm-SENTINEL"},
		{"AEDES_AI_PROVIDERS_OPENROUTER_TIMEOUT", "soon-SENTINEL"},
		{"AEDES_AI_PROVIDERS_OPENROUTER_ALLOW_ANY_MODEL", "perhaps-SENTINEL"},
		{"AEDES_AI_BYOK_ALLOWED_PORTS", "443,https-SENTINEL"},
		{"AEDES_AI_RATE_LIMITS_PER_PEER_RATE", "fast-SENTINEL"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := loadAIBase(t, tc.name+"="+tc.val)
			if err == nil || !strings.Contains(err.Error(), tc.name) || strings.Contains(err.Error(), "SENTINEL") {
				t.Fatalf("%v", err)
			}
		})
	}
}

func TestAIConfigEnvUnknownVariablesAreReported(t *testing.T) {
	_, warns, err := loadAIBase(t,
		"AEDES_AI_ENABLD=true",                           // typo in a scalar key
		"AEDES_AI_PROVIDERS_OPENROUTER_DEFAULT_MODELS=x", // known provider, unknown field
		"AEDES_AI_PROVIDERS_OPENROUTER_API_KEY=k-"+randHex(t, 6))
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"AEDES_AI_ENABLD", "AEDES_AI_PROVIDERS_OPENROUTER_DEFAULT_MODELS"} {
		if !hasWarning(warns, LevelWarn, name, "unknown environment variable") {
			t.Errorf("%s not reported: %v", name, warns)
		}
	}
	for _, w := range warns {
		if w.Level == LevelWarn && strings.Contains(w.Key, "API_KEY") {
			t.Errorf("a valid override was reported: %s", w)
		}
	}
}

func TestAIConfigBYOKAliasPrecedence(t *testing.T) {
	yml := func(body string) string { return writeFile(t, "c.yaml", "ai:\n  enabled: false\n"+body) }
	cases := []struct {
		name    string
		body    string
		env     []string
		want    bool
		wantErr bool
	}{
		{"neither set", "", nil, false, false},
		{"alias only", "  allow_user_custom_providers: true\n", nil, true, false},
		{"byok only", "  byok: {enabled: true}\n", nil, true, false},
		{"both equal", "  allow_user_custom_providers: true\n  byok: {enabled: true}\n", nil, true, false},
		{"both differ", "  allow_user_custom_providers: true\n  byok: {enabled: false}\n", nil, false, true},
		{"env byok replaces the file's alias", "  allow_user_custom_providers: true\n", list("AEDES_AI_BYOK_ENABLED=false"), false, false},
		{"env alias replaces the file's byok", "  byok: {enabled: false}\n", list("AEDES_AI_ALLOW_USER_CUSTOM_PROVIDERS=true"), true, false},
		{"env sets both and they differ", "", list("AEDES_AI_BYOK_ENABLED=true", "AEDES_AI_ALLOW_USER_CUSTOM_PROVIDERS=false"), false, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg, _, err := Load(yml(tc.body), append(tc.env, secretEnv(t)))
			if (err != nil) != tc.wantErr {
				t.Fatalf("err = %v, wantErr %v", err, tc.wantErr)
			}
			if tc.wantErr {
				if !strings.Contains(err.Error(), codeAIBYOKConflict) {
					t.Fatalf("%v", err)
				}
				return
			}
			if cfg.AI.BYOK.IsEnabled() != tc.want || *cfg.AI.AllowUserCustomProviders != tc.want {
				t.Fatalf("byok=%v alias=%v, want %v", cfg.AI.BYOK.IsEnabled(), *cfg.AI.AllowUserCustomProviders, tc.want)
			}
		})
	}
}

func TestAIConfigAPIKeyFile(t *testing.T) {
	key := "sk-" + randHex(t, 8)
	keyFile := writeFile(t, "key", "  "+key+"\n\n")
	empty := writeFile(t, "empty", "\n")
	yml := func(extra string) string {
		return writeFile(t, "c.yaml", "ai:\n  enabled: false\n  providers:\n    - id: p\n      base_url: https://x.example.com/v1\n      default_model: m\n"+extra)
	}
	t.Run("read into api_key, whitespace trimmed", func(t *testing.T) {
		cfg, _ := mustLoad(t, yml("      api_key_file: "+keyFile+"\n"), secretEnv(t))
		if cfg.AI.Providers[0].APIKey.Reveal() != key {
			t.Fatalf("%q", cfg.AI.Providers[0].APIKey.Reveal())
		}
	})
	t.Run("missing file is an error that names the key", func(t *testing.T) {
		_, _, err := Load(yml("      api_key_file: /no/such/key\n"), []string{secretEnv(t)})
		if err == nil || !strings.Contains(err.Error(), "ai.providers[0].api_key_file") {
			t.Fatalf("%v", err)
		}
	})
	t.Run("empty file warns", func(t *testing.T) {
		cfg, warns := mustLoad(t, yml("      api_key_file: "+empty+"\n"), secretEnv(t))
		if cfg.AI.Providers[0].APIKey.IsSet() || !hasWarning(warns, LevelWarn, "ai.providers[0].api_key_file", "empty") {
			t.Fatalf("%v", warns)
		}
	})
	t.Run("both api_key and api_key_file is V6, and the file is not read", func(t *testing.T) {
		_, _, err := Load(yml("      api_key: \"k-"+randHex(t, 6)+"\"\n      api_key_file: /no/such/key\n"), []string{secretEnv(t)})
		if err == nil || !strings.Contains(err.Error(), codeAIKeyConflict) || strings.Contains(err.Error(), "no such file") {
			t.Fatalf("%v", err)
		}
	})
	t.Run("a placeholder in the file is refused without echoing it", func(t *testing.T) {
		ph := writeFile(t, "ph", "YourOpenAiApiKey\n")
		_, _, err := Load(yml("      api_key_file: "+ph+"\n"), []string{secretEnv(t)})
		if err == nil || !strings.Contains(err.Error(), "placeholder") || strings.Contains(err.Error(), "YourOpenAiApiKey") {
			t.Fatalf("%v", err)
		}
	})
}

func TestAIConfigNormalization(t *testing.T) {
	p := writeFile(t, "c.yaml", `ai:
  enabled: false
  byok: {allow_http: true, allowed_ports: [8443]}
  providers:
    - {id: a, base_url: "https://x.example.com/v1/", default_model: m}
    - {id: b, base_url: "https://x.openai.azure.com/openai/?api-version=2024-02-01", default_model: m, capabilities: [transcribe], token_param: max_completion_tokens, max_tokens: 50}
    - {id: c, base_url: "http://h.example.com", default_model: m}
`)
	cfg, _ := mustLoad(t, p, secretEnv(t))
	a, b, c := cfg.AI.Providers[0], cfg.AI.Providers[1], cfg.AI.Providers[2]
	if a.BaseURL != "https://x.example.com/v1" || c.BaseURL != "http://h.example.com" {
		t.Errorf("trailing slash kept: %q %q", a.BaseURL, c.BaseURL)
	}
	if b.BaseURL != "https://x.openai.azure.com/openai?api-version=2024-02-01" {
		t.Errorf("the query must survive: %q", b.BaseURL)
	}
	if a.Name != "a" || a.TokenParam != "max_tokens" || a.MaxTokens != 1000 || !reflect.DeepEqual(a.Capabilities, []string{"chat", "summarize", "models"}) {
		t.Errorf("defaults not filled: %+v", a)
	}
	if b.TokenParam != "max_completion_tokens" || b.MaxTokens != 50 || !reflect.DeepEqual(b.Capabilities, []string{"transcribe"}) {
		t.Errorf("explicit values changed: %+v", b)
	}
	if !reflect.DeepEqual(cfg.AI.BYOK.AllowedPorts, []int{8443, 80}) {
		t.Errorf("80 is added when allow_http is on: %v", cfg.AI.BYOK.AllowedPorts)
	}
}

func TestAIConfigDefaultHeadersAndExtraHeadersKeepTheirCase(t *testing.T) {
	p := writeFile(t, "c.yaml", `ai:
  enabled: false
  byok: {default_headers: {X-Title: Aedes}}
  providers:
    - {id: a, base_url: "https://x.example.com", default_model: m, extra_headers: {X-Source-App: aedes, "HTTP-Referer": "https://meet.example.com"}}
`)
	cfg, _ := mustLoad(t, p, secretEnv(t))
	if cfg.AI.BYOK.DefaultHeaders["X-Title"] != "Aedes" || cfg.AI.Providers[0].ExtraHeaders["X-Source-App"].Reveal() != "aedes" {
		t.Fatalf("%+v", cfg.AI)
	}
}

func TestAIConfigSecretsNeverRender(t *testing.T) {
	key, hdr := "sk-"+randHex(t, 10), "hv-"+randHex(t, 10)
	p := writeFile(t, "c.yaml", fmt.Sprintf("ai:\n  enabled: false\n  providers:\n    - {id: a, base_url: \"https://x.example.com\", default_model: m, api_key: %q, extra_headers: {X-Title: %q}}\n", key, hdr))
	cfg, _ := mustLoad(t, p, secretEnv(t))
	js, err := json.Marshal(cfg.AI)
	if err != nil {
		t.Fatal(err)
	}
	for name, out := range map[string]string{
		"%v": fmt.Sprintf("%v", cfg.AI), "%+v": fmt.Sprintf("%+v", cfg.AI), "%#v": fmt.Sprintf("%#v", cfg.AI), "json": string(js),
	} {
		if strings.Contains(out, key) || strings.Contains(out, hdr) {
			t.Errorf("%s rendering leaks a secret", name)
		}
	}
}

func TestAIConfigAccessors(t *testing.T) {
	cfg, _ := mustLoad(t, writeFile(t, "c.yaml", aiBaseYAML), secretEnv(t), "AEDES_AI_PROVIDERS_OPENROUTER_TIMEOUT=45s", "AEDES_AI_CAPABILITIES_TRANSLATE_PROVIDER=litellm-gateway")
	a := &cfg.AI
	if p, ok := a.Provider("openrouter"); !ok || p.ID != "openrouter" {
		t.Fatal("Provider")
	}
	if _, ok := a.Provider("custom"); ok {
		t.Fatal("custom is never a configured provider")
	}
	for capability, want := range map[string]string{
		AICapChat: "local-ollama", AICapTranslate: "litellm-gateway", AICapSummarize: "local-ollama", AICapModels: "local-ollama", "nonsense": "",
	} {
		if got := a.CapabilityProviderID(capability); got != want {
			t.Errorf("CapabilityProviderID(%s) = %q, want %q", capability, got, want)
		}
	}
	or, _ := a.Provider("openrouter")
	ol, _ := a.Provider("local-ollama")
	if a.ProviderTimeout(or) != 45*time.Second || a.ProviderTimeout(ol) != 60*time.Second || a.ProviderTimeout(ProviderConfig{}) != 60*time.Second {
		t.Errorf("ProviderTimeout: %v %v", a.ProviderTimeout(or), a.ProviderTimeout(ol))
	}
	if !ol.HasCapability(AICapChat) || ol.HasCapability(AICapTranscribe) {
		t.Error("HasCapability on the default set")
	}
	if p, _ := a.Provider("litellm-gateway"); !p.HasCapability(AICapTranslate) {
		t.Error("HasCapability on an explicit set")
	}
}

func TestAIConfigDisabledGatewayDoesNotNeedProviders(t *testing.T) {
	cfg, _ := mustLoad(t, writeFile(t, "c.yaml", "ai:\n  enabled: false\n"), secretEnv(t))
	if cfg.AI.Enabled || len(cfg.AI.Providers) != 0 {
		t.Fatalf("%+v", cfg.AI)
	}
}
