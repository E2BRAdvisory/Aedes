package config

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

func TestAIConfigEnvHeaderOverrideKeepsTheFilesSpelling(t *testing.T) {
	yml := writeFile(t, "c.yaml", `ai:
  enabled: false
  byok:
    default_headers: {x-title: Aedes}
  providers:
    - id: openrouter
      base_url: "https://openrouter.ai/api/v1"
      default_model: m
      extra_headers: {HTTP-Referer: "https://meet.example.com", x-source-app: aedes}
`)
	cfg, _ := mustLoad(t, yml, secretEnv(t),
		"AEDES_AI_PROVIDERS_OPENROUTER_EXTRA_HEADERS_HTTP_REFERER=https://other.example.com",
		"AEDES_AI_PROVIDERS_OPENROUTER_EXTRA_HEADERS_X_SOURCE_APP=override",
		"AEDES_AI_PROVIDERS_OPENROUTER_EXTRA_HEADERS_X_NEW=added",
		"AEDES_AI_BYOK_DEFAULT_HEADERS_X_TITLE=Other",
		"AEDES_AI_BYOK_DEFAULT_HEADERS_X_ADDED=yes")
	p, _ := cfg.AI.Provider("openrouter")
	got := map[string]string{}
	for k, v := range p.ExtraHeaders {
		got[k] = v.Reveal()
	}
	want := map[string]string{"HTTP-Referer": "https://other.example.com", "x-source-app": "override", "X-New": "added"}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("extra_headers = %v, want %v", got, want)
	}
	if h := map[string]string(cfg.AI.BYOK.DefaultHeaders); fmt.Sprint(h) != fmt.Sprint(map[string]string{"x-title": "Other", "X-Added": "yes"}) {
		t.Errorf("default_headers = %v", h)
	}
	// The spec's own example fixture, overridden with its canonical-cased name.
	cfg, _ = mustLoad(t, filepath.Join("testdata", "ai_full.yaml"), secretEnv(t),
		"AEDES_AI_PROVIDERS_OPENROUTER_EXTRA_HEADERS_HTTP_REFERER=https://other.example.com")
	if p, _ := cfg.AI.Provider("openrouter"); len(p.ExtraHeaders) != 2 || p.ExtraHeaders["HTTP-Referer"].Reveal() != "https://other.example.com" {
		t.Errorf("fixture override: %v", p.ExtraHeaders)
	}
}

func TestAIConfigSecretFileErrorsNeverEchoThePath(t *testing.T) {
	const sentinel = "sk-SENTINEL-pasted-by-mistake"
	missing := "/nonexistent/" + sentinel
	dir := t.TempDir() // a directory is "not readable", not "not found"
	unreadable := filepath.Join(dir, sentinel)
	if err := os.WriteFile(unreadable, []byte("x"), 0o000); err != nil {
		t.Fatal(err)
	}
	ymlFile := func(path string) string {
		return writeFile(t, "c.yaml", "ai:\n  enabled: false\n  providers:\n    - {id: p, base_url: \"https://x.example.com/v1\", default_model: m, api_key_file: \""+path+"\"}\n")
	}
	cases := []struct {
		name     string
		yaml     string
		env      []string
		wantKey  string
		wantText string
	}{
		{"api_key_file in YAML (missing)", ymlFile(missing), nil, "ai.providers[0].api_key_file", "secret file not found"},
		{"api_key_file in YAML (directory)", ymlFile(filepath.Join(dir, "d", "..")), nil, "ai.providers[0].api_key_file", "secret file not readable"},
		{"AEDES_AI_PROVIDERS_<ID>_API_KEY_FILE", writeFile(t, "c.yaml", aiBaseYAML), list("AEDES_AI_PROVIDERS_OPENROUTER_API_KEY_FILE=" + missing), "AEDES_AI_PROVIDERS_OPENROUTER_API_KEY_FILE", "secret file not found"},
		{"WHISPER_API_KEY_FILE", "", list("WHISPER_ENABLED=true", "WHISPER_API_KEY_FILE="+missing), "WHISPER_API_KEY_FILE", "secret file not found"},
		{"AEDES_AUTH_SECRET_FILE", "", list("AEDES_AUTH_SECRET_FILE=" + missing), "AEDES_AUTH_SECRET_FILE", "secret file not found"},
	}
	if os.Geteuid() != 0 && runtime.GOOS != "windows" {
		cases = append(cases, struct {
			name     string
			yaml     string
			env      []string
			wantKey  string
			wantText string
		}{"permission denied", "", list("AEDES_AUTH_SECRET_FILE=" + unreadable), "AEDES_AUTH_SECRET_FILE", "secret file not readable"})
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := tc.env
			if !strings.Contains(strings.Join(env, " "), "AEDES_AUTH_SECRET") {
				env = append(env, secretEnv(t))
			}
			_, warns, err := Load(tc.yaml, env)
			if err == nil {
				t.Fatal("expected an error")
			}
			text := err.Error()
			for _, w := range warns {
				text += "\n" + w.String()
			}
			if !strings.Contains(text, tc.wantKey) || !strings.Contains(text, tc.wantText) {
				t.Errorf("want %q and %q in:\n%s", tc.wantKey, tc.wantText, text)
			}
			if strings.Contains(text, sentinel) || strings.Contains(text, "/nonexistent") {
				t.Errorf("the path reached the error:\n%s", text)
			}
		})
	}
	t.Run("reload status", func(t *testing.T) {
		keyFile := filepath.Join(t.TempDir(), "k")
		if err := os.WriteFile(keyFile, []byte("sk-"+randHex(t, 6)), 0o600); err != nil {
			t.Fatal(err)
		}
		f := newReloadFixture(t, fmt.Sprintf("ai:\n  enabled: false\n  providers:\n    - {id: p, base_url: \"https://x.example.com/v1\", default_model: m, api_key_file: %s}\n", keyFile))
		l := f.live(t)
		f.write(t, "ai:\n  enabled: false\n  providers:\n    - {id: p, base_url: \"https://x.example.com/v1\", default_model: m, api_key_file: \""+missing+"\"}\n")
		if _, err := l.Reload(context.Background()); err == nil || l.Status().Err == nil {
			t.Fatal("expected a failure")
		}
		if got := l.Status().Err.Error(); strings.Contains(got, sentinel) || !strings.Contains(got, "secret file not found") {
			t.Fatalf("status error: %s", got)
		}
	})
}

func TestAILegacyEnvTranslationFallsBackToTheChatGPTEndpointWithChatOff(t *testing.T) {
	cfg, warns, errs := legacyOnly(t, nil, "CHATGPT_APIKEY=k1-SENTINEL", "CHATGPT_BASE_PATH=https://gw.example.com/v1/", "CHATGPT_MODEL=gpt-x", "CHAT_TRANSLATION_ENABLED=true")
	if len(errs) != 0 {
		t.Fatal(errs)
	}
	p := prov(cfg, "legacy-translation")
	if p.APIKey.Reveal() != "k1-SENTINEL" || p.BaseURL != "https://gw.example.com/v1" || p.DefaultModel != "gpt-x" {
		t.Fatalf("the translation provider did not take the CHATGPT endpoint and key: %+v", p)
	}
	for _, k := range []string{"CHATGPT_APIKEY", "CHATGPT_BASE_PATH"} {
		if !hasWarning(warns, LevelWarn, k, "mapped to ai.providers[legacy-translation]") {
			t.Errorf("%s not reported as used: %v", k, warns)
		}
	}
	if hasWarning(warns, LevelWarn, "ai.providers[legacy-translation].api_key", "credentials") {
		t.Error("a provider that got its key must not warn")
	}
	for _, w := range warns {
		if strings.Contains(w.String(), "SENTINEL") {
			t.Errorf("leak: %s", w)
		}
	}
}

func TestAILegacyEnvWarnsForProvidersLeftWithoutAKey(t *testing.T) {
	cases := []struct {
		name string
		env  []string
		key  string
		warn bool
	}{
		{"chat, public endpoint, no key", list("CHATGPT_ENABLED=true"), "ai.providers[legacy-chatgpt].api_key", true},
		{"chat with a key", list("CHATGPT_ENABLED=true", "CHATGPT_APIKEY=sk-key-1234"), "ai.providers[legacy-chatgpt].api_key", false},
		{"chat with the template placeholder", list("CHATGPT_ENABLED=true", "CHATGPT_APIKEY=YourOpenAiApiKey"), "ai.providers[legacy-chatgpt].api_key", true},
		{"translation only, no key", list("CHAT_TRANSLATION_ENABLED=true"), "ai.providers[legacy-translation].api_key", true},
		{"whisper, public default endpoint, no key", list("WHISPER_ENABLED=true"), "ai.providers[legacy-whisper].api_key", true},
		{"whisper on loopback needs no key", list("WHISPER_ENABLED=true", "WHISPER_BASE_PATH=http://127.0.0.1:8000/v1"), "ai.providers[legacy-whisper].api_key", false},
		{"whisper on a container service name", list("WHISPER_ENABLED=true", "WHISPER_BASE_PATH=http://speaches:8000/v1"), "ai.providers[legacy-whisper].api_key", false},
		{"whisper on a private address", list("WHISPER_ENABLED=true", "WHISPER_BASE_PATH=http://10.1.2.3:8000/v1"), "ai.providers[legacy-whisper].api_key", false},
		{"whisper on a public host", list("WHISPER_ENABLED=true", "WHISPER_BASE_PATH=https://stt.example.com/v1"), "ai.providers[legacy-whisper].api_key", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, warns, errs := legacyOnly(t, nil, tc.env...)
			if len(errs) != 0 {
				t.Fatal(errs)
			}
			if got := hasWarning(warns, LevelWarn, tc.key, "without credentials"); got != tc.warn {
				t.Fatalf("warning = %v, want %v: %v", got, tc.warn, warns)
			}
		})
	}
}

func TestAILegacyEnvFallbackModelIsReported(t *testing.T) {
	t.Run("CHATGPT_MODEL unset", func(t *testing.T) {
		cfg, warns, _ := legacyOnly(t, nil, "CHATGPT_ENABLED=true")
		if prov(cfg, "legacy-chatgpt").DefaultModel != "gpt-4o-mini" ||
			!hasWarning(warns, LevelWarn, "ai.providers[legacy-chatgpt].default_model", "CHATGPT_MODEL is not set, using gpt-4o-mini") {
			t.Fatalf("%v", warns)
		}
	})
	t.Run("CHATGPT_MODEL set", func(t *testing.T) {
		_, warns, _ := legacyOnly(t, nil, "CHATGPT_ENABLED=true", "CHATGPT_MODEL=gpt-4.1")
		if hasWarning(warns, LevelWarn, "ai.providers[legacy-chatgpt].default_model", "") {
			t.Fatalf("%v", warns)
		}
	})
	t.Run("translation provider with no model anywhere", func(t *testing.T) {
		_, warns, _ := legacyOnly(t, nil, "CHAT_TRANSLATION_ENABLED=true")
		if !hasWarning(warns, LevelWarn, "ai.providers[legacy-translation].default_model", "using gpt-4o-mini") {
			t.Fatalf("%v", warns)
		}
	})
}

func TestAIConfigProviderReturnsACopyOfTheSharedSnapshot(t *testing.T) {
	f := newReloadFixture(t, aiBaseYAML)
	f.env = append(f.env, "AEDES_AI_PROVIDERS_OPENROUTER_TEMPERATURE=0.5", "AEDES_AI_PROVIDERS_OPENROUTER_EXTRA_HEADERS_X_KEEP=orig")
	l := f.live(t)
	snap := l.Current()

	p, ok := snap.Config.AI.Provider("openrouter")
	if !ok {
		t.Fatal("provider missing")
	}
	p.DefaultModel = "mutated"
	p.Models[0] = "mutated"
	p.Capabilities[0] = "mutated"
	p.ExtraHeaders["X-Keep"] = "mutated"
	p.ExtraHeaders["X-New"] = "mutated"
	*p.Temperature = 1.9
	p.APIKey = "mutated"

	q, _ := l.Current().Config.AI.Provider("openrouter")
	if q.DefaultModel != "a/b" || q.Models[0] != "a/b" || q.Capabilities[0] != "chat" || q.ExtraHeaders["X-Keep"].Reveal() != "orig" ||
		len(q.ExtraHeaders) != 2 || *q.Temperature != 0.5 || q.APIKey.Reveal() != "from-file-not-set" {
		t.Fatalf("a consumer's copy changed the shared snapshot: %+v", q)
	}
	if raw := snap.Config.AI.Providers[1]; raw.DefaultModel != "a/b" || raw.Models[0] != "a/b" || *raw.Temperature != 0.5 {
		t.Fatalf("the snapshot itself changed: %+v", raw)
	}
	if _, ok := snap.Config.AI.Provider("ghost"); ok {
		t.Fatal("unknown id found")
	}
}

func TestAIConfigRedactedBaseURLAndSerialisation(t *testing.T) {
	const sentinel = "SENTINEL-gateway-key-91"
	p := ProviderConfig{
		ID: "gw", Name: "GW", DefaultModel: "m",
		BaseURL: "https://user:" + sentinel + "@gw.example.com:8443/openai/v1?api_key=" + sentinel + "&api-version=1#" + sentinel,
		APIKey:  Secret(sentinel), ExtraHeaders: map[string]Secret{"X-K": Secret(sentinel)},
	}
	if got := p.RedactedBaseURL(); got != "https://gw.example.com:8443/openai/v1" {
		t.Fatalf("RedactedBaseURL = %q", got)
	}
	for _, bad := range []string{"", "not a url", "https:///v1", "://" + sentinel, "%zz" + sentinel} {
		bp := ProviderConfig{BaseURL: bad}
		if got := bp.RedactedBaseURL(); got != "" {
			t.Errorf("RedactedBaseURL(%q) = %q, want empty", bad, got)
		}
	}
	js, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	ym, err := yaml.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	cfg := Default()
	cfg.AI.Providers = []ProviderConfig{p}
	jsCfg, _ := json.Marshal(cfg.AI)
	ymCfg, _ := yaml.Marshal(cfg.AI)
	for name, out := range map[string]string{
		"json": string(js), "yaml": string(ym), "json AIConfig": string(jsCfg), "yaml AIConfig": string(ymCfg),
		"%v": fmt.Sprintf("%v", p), "%+v": fmt.Sprintf("%+v", p), "%#v": fmt.Sprintf("%#v", p), "%q": fmt.Sprintf("%q", p),
		"%+v AIConfig": fmt.Sprintf("%+v", cfg.AI), "%#v AIConfig": fmt.Sprintf("%#v", cfg.AI), "%v *ProviderConfig": fmt.Sprintf("%v", &p),
	} {
		if strings.Contains(out, sentinel) {
			t.Errorf("%s rendering leaks the query, userinfo or a secret: %s", name, out)
		}
	}
	if !strings.Contains(string(js), "gw.example.com:8443/openai/v1") || !strings.Contains(string(ym), "id: gw") {
		t.Errorf("the redacted renderings lost the useful fields:\n%s\n%s", js, ym)
	}
	// The value in the config is untouched: only the renderings are redacted.
	if !strings.Contains(p.BaseURL, "api-version=1") {
		t.Error("the stored base_url must keep its query")
	}
}

func TestAIValidateDefaultHeadersWithCredentialNamesWarn(t *testing.T) {
	for _, tc := range []struct {
		name     string
		wantWarn bool
		wantErr  bool
	}{
		{"X-API-Key", true, false}, {"Api-Key", true, false}, {"Cookie", true, false}, {"X-Auth-Token", true, false},
		{"x-secret", true, false}, {"X-Title", false, false}, {"HTTP-Referer", false, false},
		{"Authorization", false, true}, {"Proxy-Authorization", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := aiValidConfig(t)
			c.AI.BYOK.DefaultHeaders = map[string]string{tc.name: "v"}
			errs, warns := validate(c)
			if (len(errs) != 0) != tc.wantErr {
				t.Fatalf("errors = %v", errs)
			}
			if got := hasWarning(warns, LevelWarn, "ai.byok.default_headers."+tc.name, "looks like a credential"); got != tc.wantWarn {
				t.Fatalf("warning = %v, want %v: %v", got, tc.wantWarn, warns)
			}
		})
	}
}
