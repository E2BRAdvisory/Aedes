package config

import (
	"reflect"
	"strings"
	"testing"
)

// prov returns a copy of the provider with the id, or a marker value when it is missing.
func prov(c *Config, id string) ProviderConfig {
	if p, ok := c.AI.Provider(id); ok {
		return p
	}
	return ProviderConfig{ID: "<missing " + id + ">"}
}

func tempOf(p ProviderConfig) any {
	if p.Temperature == nil {
		return nil
	}
	return *p.Temperature
}

// aiLegacyCases has one entry per CHATGPT_*, CHAT_TRANSLATION_* and WHISPER_* variable of
// [03] 2.7, each with the companion variables it needs. TestLegacyEnvTable and
// TestAILegacyEnvTable both run them.
func aiLegacyCases() []legacyCase {
	const (
		chat  = "CHATGPT_ENABLED=true"
		trans = "CHAT_TRANSLATION_ENABLED=true"
		whis  = "WHISPER_ENABLED=true"
	)
	return []legacyCase{
		{key: "CHATGPT_ENABLED", env: list(chat), level: LevelWarn,
			check: func(c *Config) any {
				return [4]any{c.AI.Enabled, c.AI.DefaultProvider, c.AI.Capabilities.Chat.Enabled, prov(c, "legacy-chatgpt").Capabilities}
			},
			want: [4]any{true, "legacy-chatgpt", true, []string{"chat", "summarize", "models"}}},
		{key: "CHATGPT_BASE_PATH", env: list(chat, "CHATGPT_BASE_PATH=https://llm.example.com/v1/"), level: LevelWarn,
			check: func(c *Config) any { return prov(c, "legacy-chatgpt").BaseURL }, want: "https://llm.example.com/v1"},
		{key: "CHATGPT_APIKEY", env: list(chat, "CHATGPT_APIKEY=sk-SENTINEL-chat-key"), level: LevelWarn,
			check: func(c *Config) any { return prov(c, "legacy-chatgpt").APIKey.Reveal() }, want: "sk-SENTINEL-chat-key"},
		{key: "CHATGPT_MODEL", env: list(chat, "CHATGPT_MODEL=gpt-4.1-mini"), level: LevelWarn,
			check: func(c *Config) any { return prov(c, "legacy-chatgpt").DefaultModel }, want: "gpt-4.1-mini"},
		{key: "CHATGPT_MAX_TOKENS", env: list(chat, "CHATGPT_MAX_TOKENS=777"), level: LevelWarn,
			check: func(c *Config) any { return prov(c, "legacy-chatgpt").MaxTokens }, want: 777},
		{key: "CHATGPT_TEMPERATURE", env: list(chat, "CHATGPT_TEMPERATURE=0.7"), level: LevelWarn,
			check: func(c *Config) any { return tempOf(prov(c, "legacy-chatgpt")) }, want: 0.7},
		{key: "CHATGPT_REASONING_EFFORT", env: list(chat, "CHATGPT_TEMPERATURE=0.7", "CHATGPT_REASONING_EFFORT=high"), level: LevelWarn,
			check: func(c *Config) any {
				p := prov(c, "legacy-chatgpt")
				return [3]any{p.ReasoningEffort, p.TokenParam, tempOf(p)}
			},
			want: [3]any{"high", "max_completion_tokens", nil}},

		{key: "CHAT_TRANSLATION_ENABLED", env: list(chat, trans), level: LevelWarn,
			check: func(c *Config) any {
				return [3]any{c.AI.Capabilities.Translate.Enabled, c.AI.Capabilities.Translate.Provider, prov(c, "legacy-chatgpt").Capabilities}
			},
			want: [3]any{true, "legacy-chatgpt", []string{"chat", "summarize", "models", "translate"}}},
		{key: "CHAT_TRANSLATION_BASE_PATH", env: list(chat, "CHATGPT_APIKEY=sk-SENTINEL-chat-key", trans, "CHAT_TRANSLATION_BASE_PATH=https://tr.example.com/v1/"), level: LevelWarn,
			check: func(c *Config) any {
				return [3]any{prov(c, "legacy-translation").BaseURL, c.AI.Capabilities.Translate.Provider, prov(c, "legacy-translation").APIKey.Reveal()}
			},
			want: [3]any{"https://tr.example.com/v1", "legacy-translation", "sk-SENTINEL-chat-key"}},
		{key: "CHAT_TRANSLATION_APIKEY", env: list(chat, trans, "CHAT_TRANSLATION_APIKEY=sk-SENTINEL-tr-key"), level: LevelWarn,
			check: func(c *Config) any {
				return [2]any{prov(c, "legacy-translation").APIKey.Reveal(), prov(c, "legacy-translation").Capabilities}
			},
			want: [2]any{"sk-SENTINEL-tr-key", []string{"translate"}}},
		{key: "CHAT_TRANSLATION_MODEL", env: list("CHAT_TRANSLATION_MODEL=gpt-4o-mini-tr"), level: LevelWarn,
			check: func(c *Config) any { return c.AI.Capabilities.Translate.Model }, want: "gpt-4o-mini-tr"},
		{key: "CHAT_TRANSLATION_REASONING_EFFORT", env: list("CHAT_TRANSLATION_REASONING_EFFORT=Low"), level: LevelWarn,
			check: func(c *Config) any { return c.AI.Capabilities.Translate.ReasoningEffort }, want: "low"},
		{key: "CHAT_TRANSLATION_MAX_CHARS", env: list("CHAT_TRANSLATION_MAX_CHARS=555"), level: LevelWarn,
			check: func(c *Config) any { return c.AI.Capabilities.Translate.MaxChars }, want: 555},
		{key: "CHAT_TRANSLATION_MAX_TOKENS", env: list("CHAT_TRANSLATION_MAX_TOKENS=444"), level: LevelWarn,
			check: func(c *Config) any { return c.AI.Capabilities.Translate.MaxTokens }, want: 444},
		{key: "CHAT_TRANSLATION_RATE_LIMIT", env: list("CHAT_TRANSLATION_RATE_LIMIT=7"), level: LevelWarn,
			check: func(c *Config) any { return c.AI.Capabilities.Translate.RatePerMinute }, want: 7},

		{key: "WHISPER_ENABLED", env: list(whis), level: LevelWarn,
			check: func(c *Config) any {
				return [4]any{c.AI.Enabled, c.AI.Capabilities.Transcribe.Enabled, c.AI.Capabilities.Transcribe.Provider, prov(c, "legacy-whisper").Capabilities}
			},
			want: [4]any{true, true, "legacy-whisper", []string{"transcribe"}}},
		{key: "WHISPER_BASE_PATH", env: list(whis, "WHISPER_BASE_PATH=http://speaches.internal:8000/v1/"), level: LevelWarn,
			check: func(c *Config) any { return prov(c, "legacy-whisper").BaseURL }, want: "http://speaches.internal:8000/v1"},
		{key: "WHISPER_API_KEY", env: list(whis, "WHISPER_API_KEY=sk-SENTINEL-whisper"), level: LevelWarn,
			check: func(c *Config) any { return prov(c, "legacy-whisper").APIKey.Reveal() }, want: "sk-SENTINEL-whisper"},
		{key: "WHISPER_MODEL", env: list(whis, "WHISPER_MODEL=Systran/faster-whisper-small"), level: LevelWarn,
			check: func(c *Config) any {
				return [2]any{c.AI.Capabilities.Transcribe.Model, prov(c, "legacy-whisper").DefaultModel}
			},
			want: [2]any{"Systran/faster-whisper-small", "Systran/faster-whisper-small"}},
		{key: "WHISPER_LANGUAGE", env: list("WHISPER_LANGUAGE=it"), level: LevelWarn,
			check: func(c *Config) any { return c.AI.Capabilities.Transcribe.Language }, want: "it"},
		{key: "WHISPER_SEGMENT_SECONDS", env: list("WHISPER_SEGMENT_SECONDS=5"), level: LevelWarn,
			check: func(c *Config) any { return c.AI.Capabilities.Transcribe.SegmentSeconds }, want: 5},
		{key: "WHISPER_MAX_AUDIO_BYTES", env: list("WHISPER_MAX_AUDIO_BYTES=999999999999"), level: LevelWarn,
			check: func(c *Config) any { return c.AI.Capabilities.Transcribe.MaxAudioBytes }, want: int64(26214400)},
	}
}

// TestAILegacyEnvTable: one subtest per variable of [03] 2.7, applied alone on top of the
// defaults. Each reports exactly where it went, without its value.
func TestAILegacyEnvTable(t *testing.T) {
	cases := aiLegacyCases()
	seen := map[string]bool{}
	for _, tc := range cases {
		seen[tc.key] = true
		t.Run(tc.key, func(t *testing.T) {
			cfg, warns, errs := legacyOnly(t, nil, tc.env...)
			if len(errs) != 0 {
				t.Fatalf("errors: %v", errs)
			}
			if got := tc.check(cfg); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("got %#v, want %#v", got, tc.want)
			}
			n := 0
			for _, w := range warns {
				if w.Key == tc.key && strings.Contains(w.Msg, "mapped to") {
					n++
					if w.Level != LevelWarn {
						t.Errorf("an applied variable is reported at WARN, got level %d", w.Level)
					}
				}
			}
			if n != 1 {
				t.Errorf("want exactly one \"mapped to\" report for %s, got %d: %v", tc.key, n, warns)
			}
			for _, w := range warns {
				for _, e := range tc.env {
					if _, v, _ := strings.Cut(e, "="); len(v) >= 6 && strings.Contains(w.String(), v) {
						t.Errorf("report %q leaks the value of %s", w, e)
					}
				}
			}
		})
	}
	for _, k := range legacyAIKeys {
		if !seen[k.key] {
			t.Errorf("legacyAIKeys has %s but aiLegacyCases does not", k.key)
		}
	}
	if len(legacyAIKeys) != 22 {
		t.Errorf("[03] 2.7 lists 22 AI variables, the registry has %d", len(legacyAIKeys))
	}
}

func TestAILegacyEnvNotAppliedWithoutEnabled(t *testing.T) {
	// The provider-building variables mean nothing while their *_ENABLED is not true: they are
	// reported at INFO and no provider appears.
	for _, key := range []string{"CHATGPT_BASE_PATH", "CHATGPT_APIKEY", "CHATGPT_MODEL", "CHATGPT_MAX_TOKENS",
		"CHATGPT_TEMPERATURE", "CHATGPT_REASONING_EFFORT", "CHAT_TRANSLATION_BASE_PATH", "CHAT_TRANSLATION_APIKEY",
		"WHISPER_BASE_PATH", "WHISPER_API_KEY"} {
		t.Run(key, func(t *testing.T) {
			cfg, warns, errs := legacyOnly(t, nil, key+"=1")
			if len(errs) != 0 {
				t.Fatalf("errors: %v", errs)
			}
			if len(cfg.AI.Providers) != 0 {
				t.Fatalf("a provider was built from %s alone: %+v", key, cfg.AI.Providers)
			}
			if !hasWarning(warns, LevelInfo, key, "not applied") {
				t.Errorf("%v", warns)
			}
		})
	}
}

func TestAILegacyEnvFullLoadValidates(t *testing.T) {
	cases := []struct {
		name string
		env  []string
		want func(t *testing.T, c *Config)
	}{
		{"chat only", list("CHATGPT_ENABLED=true", "CHATGPT_APIKEY=sk-"+randHex(t, 8)), func(t *testing.T, c *Config) {
			if !c.AI.Enabled || c.AI.DefaultProvider != "legacy-chatgpt" || len(c.AI.Providers) != 1 {
				t.Fatalf("%+v", c.AI)
			}
			if p := prov(c, "legacy-chatgpt"); p.BaseURL != "https://api.openai.com/v1" || p.DefaultModel == "" || len(p.Models) != 0 {
				t.Fatalf("%+v", p)
			}
		}},
		{"chat and whisper", list("CHATGPT_ENABLED=true", "CHATGPT_APIKEY=sk-"+randHex(t, 8), "WHISPER_ENABLED=true", "WHISPER_BASE_PATH=http://speaches:8000/v1"), func(t *testing.T, c *Config) {
			if !c.AI.Capabilities.Transcribe.Enabled || c.AI.Capabilities.Transcribe.Provider != "legacy-whisper" || len(c.AI.Providers) != 2 {
				t.Fatalf("%+v", c.AI)
			}
		}},
		{"whisper only (chat stays off)", list("WHISPER_ENABLED=true", "WHISPER_BASE_PATH=http://speaches:8000/v1"), func(t *testing.T, c *Config) {
			if !c.AI.Enabled || c.AI.Capabilities.Chat.Enabled || c.AI.Capabilities.Summarize.Enabled || c.AI.DefaultProvider != "" {
				t.Fatalf("%+v", c.AI)
			}
		}},
		{"translation on its own endpoint", list("CHATGPT_ENABLED=true", "CHATGPT_APIKEY=sk-"+randHex(t, 8),
			"CHAT_TRANSLATION_ENABLED=true", "CHAT_TRANSLATION_BASE_PATH=https://tr.example.com/v1", "CHAT_TRANSLATION_APIKEY=sk-"+randHex(t, 8)), func(t *testing.T, c *Config) {
			if c.AI.Capabilities.Translate.Provider != "legacy-translation" || len(c.AI.Providers) != 2 {
				t.Fatalf("%+v", c.AI)
			}
		}},
		{"translation only", list("CHAT_TRANSLATION_ENABLED=true", "CHAT_TRANSLATION_APIKEY=sk-"+randHex(t, 8)), func(t *testing.T, c *Config) {
			if !c.AI.Capabilities.Translate.Enabled || c.AI.Capabilities.Chat.Enabled || c.AI.Capabilities.Translate.Provider != "legacy-translation" {
				t.Fatalf("%+v", c.AI)
			}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg, _ := mustLoad(t, "", append(tc.env, secretEnv(t))...)
			tc.want(t, cfg)
		})
	}
}

func TestAILegacyEnvTranslationSharesProviderOnlyWhenEndpointMatches(t *testing.T) {
	key := "sk-" + randHex(t, 8)
	cases := []struct {
		name         string
		env          []string
		wantProvider string
		wantProvs    int
	}{
		{"no overrides", list("CHATGPT_ENABLED=true", "CHATGPT_APIKEY="+key, "CHAT_TRANSLATION_ENABLED=true"), "legacy-chatgpt", 1},
		{"same base path and key", list("CHATGPT_ENABLED=true", "CHATGPT_APIKEY="+key, "CHAT_TRANSLATION_ENABLED=true",
			"CHAT_TRANSLATION_BASE_PATH=https://api.openai.com/v1/", "CHAT_TRANSLATION_APIKEY="+key), "legacy-chatgpt", 1},
		{"other key", list("CHATGPT_ENABLED=true", "CHATGPT_APIKEY="+key, "CHAT_TRANSLATION_ENABLED=true",
			"CHAT_TRANSLATION_APIKEY="+key+"x"), "legacy-translation", 2},
		{"other base path", list("CHATGPT_ENABLED=true", "CHATGPT_APIKEY="+key, "CHAT_TRANSLATION_ENABLED=true",
			"CHAT_TRANSLATION_BASE_PATH=https://tr.example.com/v1"), "legacy-translation", 2},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg, _ := mustLoad(t, "", append(tc.env, secretEnv(t))...)
			if got := cfg.AI.Capabilities.Translate.Provider; got != tc.wantProvider || len(cfg.AI.Providers) != tc.wantProvs {
				t.Fatalf("provider %q with %d providers, want %q with %d", got, len(cfg.AI.Providers), tc.wantProvider, tc.wantProvs)
			}
			p := prov(cfg, tc.wantProvider)
			if !p.HasCapability(AICapTranslate) {
				t.Fatalf("%+v lacks translate", p)
			}
		})
	}
}

func TestAILegacyEnvReasoningEffortRule(t *testing.T) {
	// [03] 2.7: a non-empty effort other than "none" switches to max_completion_tokens and
	// drops the temperature; "none" and an empty value keep both.
	for _, tc := range []struct {
		effort    string
		wantParam string
		wantTemp  any
	}{
		{"high", "max_completion_tokens", nil},
		{"Minimal", "max_completion_tokens", nil},
		{"none", "", 0.4},
	} {
		t.Run(tc.effort, func(t *testing.T) {
			cfg, _, errs := legacyOnly(t, nil, "CHATGPT_ENABLED=true", "CHATGPT_TEMPERATURE=0.4", "CHATGPT_REASONING_EFFORT="+tc.effort)
			if len(errs) != 0 {
				t.Fatal(errs)
			}
			p := prov(cfg, "legacy-chatgpt")
			if p.TokenParam != tc.wantParam || tempOf(p) != tc.wantTemp {
				t.Fatalf("token_param=%q temperature=%v", p.TokenParam, tempOf(p))
			}
		})
	}
}

func TestAILegacyEnvTemplatePlaceholderKeyIsTreatedAsEmpty(t *testing.T) {
	cfg, warns, errs := legacyOnly(t, nil, "CHATGPT_ENABLED=true", "CHATGPT_APIKEY=YourOpenAiApiKey")
	if len(errs) != 0 || prov(cfg, "legacy-chatgpt").APIKey.IsSet() {
		t.Fatalf("key kept: errs=%v %+v", errs, prov(cfg, "legacy-chatgpt"))
	}
	if !hasWarning(warns, LevelWarn, "CHATGPT_APIKEY", "placeholder") {
		t.Errorf("no placeholder warning: %v", warns)
	}
	for _, w := range warns {
		if strings.Contains(w.String(), "YourOpenAiApiKey") {
			t.Errorf("warning repeats the value: %s", w)
		}
	}
}

func TestAILegacyEnvYAMLWins(t *testing.T) {
	env := list("CHATGPT_ENABLED=true", "CHATGPT_MODEL=gpt-env-model", "WHISPER_ENABLED=true")
	t.Run("ai.providers in the file skips the whole mapping", func(t *testing.T) {
		p := writeFile(t, "c.yaml", `ai:
  enabled: true
  default_provider: mine
  providers:
    - {id: mine, name: Mine, base_url: "http://127.0.0.1:11434/v1", default_model: m}
`)
		cfg, warns := mustLoad(t, p, append(env, secretEnv(t))...)
		if len(cfg.AI.Providers) != 1 || cfg.AI.Providers[0].ID != "mine" || cfg.AI.Capabilities.Transcribe.Enabled {
			t.Fatalf("legacy env leaked into a file-defined AI section: %+v", cfg.AI)
		}
		for _, k := range []string{"CHATGPT_ENABLED", "CHATGPT_MODEL", "WHISPER_ENABLED"} {
			if !hasWarning(warns, LevelInfo, k, "ai.providers is set in the configuration file") {
				t.Errorf("no ignore report for %s: %v", k, warns)
			}
		}
	})
	t.Run("a key the file sets is not overwritten", func(t *testing.T) {
		p := writeFile(t, "c.yaml", "ai:\n  enabled: false\n  capabilities:\n    transcribe:\n      language: de\n")
		cfg, _ := mustLoad(t, p, "CHATGPT_ENABLED=true", "WHISPER_ENABLED=true", "WHISPER_LANGUAGE=it", "WHISPER_BASE_PATH=http://s:8000/v1", secretEnv(t))
		if cfg.AI.Enabled || cfg.AI.Capabilities.Transcribe.Language != "de" {
			t.Fatalf("file values overwritten: enabled=%v language=%q", cfg.AI.Enabled, cfg.AI.Capabilities.Transcribe.Language)
		}
	})
}

func TestAILegacyEnvCanBeDisabled(t *testing.T) {
	cfg, warns := mustLoad(t, "", "CHATGPT_ENABLED=true", "AEDES_COMPAT_MIROTALK_ENV=false", secretEnv(t))
	if cfg.AI.Enabled || len(cfg.AI.Providers) != 0 {
		t.Fatalf("legacy mapping ran although disabled: %+v", cfg.AI)
	}
	if hasWarning(warns, LevelWarn, "CHATGPT_ENABLED", "") {
		t.Errorf("%v", warns)
	}
}

func TestAILegacyEnvSecretFromFile(t *testing.T) {
	f := writeFile(t, "key", "sk-from-file-"+randHex(t, 6)+"\n")
	cfg, warns := mustLoad(t, "", "CHATGPT_ENABLED=true", "CHATGPT_APIKEY_FILE="+f, secretEnv(t))
	got := prov(cfg, "legacy-chatgpt").APIKey.Reveal()
	if !strings.HasPrefix(got, "sk-from-file-") || strings.ContainsAny(got, "\n") {
		t.Fatalf("key not read from the file: %q", got)
	}
	for _, w := range warns {
		if strings.Contains(w.String(), got) {
			t.Errorf("warning leaks the key: %s", w)
		}
	}
	// Both forms at once are refused.
	_, _, err := Load("", []string{"CHATGPT_ENABLED=true", "CHATGPT_APIKEY=x" + randHex(t, 6), "CHATGPT_APIKEY_FILE=" + f, secretEnv(t)})
	if err == nil || !strings.Contains(err.Error(), "CHATGPT_APIKEY") {
		t.Fatalf("want an error naming CHATGPT_APIKEY, got %v", err)
	}
}

func TestAILegacyEnvBadValuesAreErrorsWithoutTheValue(t *testing.T) {
	for _, tc := range []struct{ key, val string }{
		{"CHATGPT_ENABLED", "maybe-SENTINEL"}, {"CHATGPT_MAX_TOKENS", "lots-SENTINEL"}, {"CHATGPT_MAX_TOKENS", "-5"},
		{"CHATGPT_TEMPERATURE", "warm-SENTINEL"}, {"CHAT_TRANSLATION_MAX_CHARS", "x-SENTINEL"}, {"WHISPER_SEGMENT_SECONDS", "0"},
		{"WHISPER_MAX_AUDIO_BYTES", "big-SENTINEL"},
	} {
		t.Run(tc.key+"="+tc.val, func(t *testing.T) {
			_, warns, err := Load("", []string{"CHATGPT_ENABLED=true", tc.key + "=" + tc.val, secretEnv(t)})
			if tc.key == "CHATGPT_ENABLED" {
				_, warns, err = Load("", []string{tc.key + "=" + tc.val, secretEnv(t)})
			}
			if err == nil || !strings.Contains(err.Error(), tc.key) {
				t.Fatalf("want an error naming %s, got %v", tc.key, err)
			}
			if strings.Contains(err.Error(), "SENTINEL") {
				t.Errorf("error repeats the value: %v", err)
			}
			for _, w := range warns {
				if strings.Contains(w.String(), "SENTINEL") {
					t.Errorf("warning repeats the value: %s", w)
				}
			}
		})
	}
}

func TestAILegacyEnvAedesOverrideWinsOverLegacy(t *testing.T) {
	// AEDES_AI_PROVIDERS_<ID>_* reaches the providers the legacy variables synthesise.
	cfg, _ := mustLoad(t, "", "CHATGPT_ENABLED=true", "CHATGPT_MODEL=gpt-legacy", "AEDES_AI_PROVIDERS_LEGACY_CHATGPT_DEFAULT_MODEL=gpt-aedes", secretEnv(t))
	if got := prov(cfg, "legacy-chatgpt").DefaultModel; got != "gpt-aedes" {
		t.Fatalf("default_model = %q", got)
	}
}
