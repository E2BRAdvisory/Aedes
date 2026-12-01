package config

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

// aiSentinel stands in for an API key, a header value or a token in a URL. No validation
// message or warning may ever contain it.
const aiSentinel = "sk-SENTINEL-do-not-leak-7f3a9c"

// aiValidConfig is a minimal enabled gateway that passes validation.
func aiValidConfig(t testing.TB) *Config {
	t.Helper()
	c := validConfig(t)
	c.AI.Enabled = true
	c.AI.DefaultProvider = "main"
	c.AI.BYOK.Enabled, c.AI.AllowUserCustomProviders = boolPtr(false), boolPtr(false)
	c.AI.Providers = []ProviderConfig{{
		ID: "main", Name: "Main", BaseURL: "https://llm.example.com/v1?token=" + aiSentinel,
		APIKey: Secret(aiSentinel), DefaultModel: "m1", Models: []string{"m1", "m2"},
		ExtraHeaders: map[string]Secret{"X-Source-App": Secret(aiSentinel)},
		TokenParam:   "max_tokens", MaxTokens: 1000, Capabilities: []string{"chat", "summarize", "models", "translate", "transcribe"},
	}}
	return c
}

type aiRuleCase struct {
	name     string // starts with the rule number: "V1 ..."
	mutate   func(c *Config)
	wantCode string // "" = must validate
	wantPath string // substring of the error path
}

func runAIRuleCases(t *testing.T, cases []aiRuleCase) {
	t.Helper()
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := aiValidConfig(t)
			tc.mutate(c)
			errs, warns := validate(c)
			var text strings.Builder
			for _, e := range errs {
				text.WriteString(e.Error() + "\n")
			}
			for _, w := range warns {
				text.WriteString(w.String() + "\n")
			}
			if strings.Contains(text.String(), aiSentinel) {
				t.Errorf("a secret value leaked into the validation output:\n%s", text.String())
			}
			if tc.wantCode == "" {
				if len(errs) != 0 {
					t.Fatalf("want valid, got:\n%s", text.String())
				}
				return
			}
			for _, e := range errs {
				var fe *FieldError
				if errors.As(e, &fe) && fe.Code == tc.wantCode && strings.Contains(fe.Path, tc.wantPath) {
					return
				}
			}
			t.Fatalf("want error %s at %q, got:\n%s", tc.wantCode, tc.wantPath, text.String())
		})
	}
}

func setProvider(f func(p *ProviderConfig)) func(c *Config) {
	return func(c *Config) { f(&c.AI.Providers[0]) }
}

func TestAIValidateV1ProviderID(t *testing.T) {
	id := func(v string) func(*Config) { return setProvider(func(p *ProviderConfig) { p.ID = v; p.Name = v }) }
	runAIRuleCases(t, []aiRuleCase{
		{"V1 valid slug", func(c *Config) { id("a")(c); c.AI.DefaultProvider = "a" }, "", ""},
		{"V1 valid 63 chars", func(c *Config) { v := "a" + strings.Repeat("b", 62); id(v)(c); c.AI.DefaultProvider = v }, "", ""},
		{"V1 valid digits and hyphens", func(c *Config) { id("0-a-1")(c); c.AI.DefaultProvider = "0-a-1" }, "", ""},
		{"V1 valid custom-prefixed id", func(c *Config) { id("custom-2")(c); c.AI.DefaultProvider = "custom-2" }, "", ""},
		{"V1 invalid upper case", id("Main"), codeAIIDInvalid, "providers[0].id"},
		{"V1 invalid underscore", id("my_provider"), codeAIIDInvalid, "providers[0].id"},
		{"V1 invalid leading hyphen", id("-a"), codeAIIDInvalid, "providers[0].id"},
		{"V1 invalid empty", id(""), codeAIIDInvalid, "providers[0].id"},
		{"V1 invalid 64 chars", id("a" + strings.Repeat("b", 63)), codeAIIDInvalid, "providers[0].id"},
		{"V1 invalid duplicate", func(c *Config) {
			c.AI.Providers = append(c.AI.Providers, c.AI.Providers[0])
		}, codeAIIDDuplicate, "providers[1].id"},
		{"V1 invalid reserved custom", func(c *Config) { id("custom")(c); c.AI.DefaultProvider = "custom" }, codeAIIDReserved, "providers[0].id"},
		{"V1 invalid reserved byok (metric label)", func(c *Config) { id("byok")(c); c.AI.DefaultProvider = "byok" }, codeAIIDReserved, "providers[0].id"},
		{"V1 invalid reserved other (metric label)", func(c *Config) { id("other")(c); c.AI.DefaultProvider = "other" }, codeAIIDReserved, "providers[0].id"},
		{"V1 valid byok-prefixed id", func(c *Config) { id("byok-2")(c); c.AI.DefaultProvider = "byok-2" }, "", ""},
	})
}

func TestAIValidateV2BaseURL(t *testing.T) {
	url := func(v string) func(*Config) { return setProvider(func(p *ProviderConfig) { p.BaseURL = v }) }
	runAIRuleCases(t, []aiRuleCase{
		{"V2 valid https", url("https://llm.example.com/v1"), "", ""},
		{"V2 valid http local", url("http://127.0.0.1:11434/v1"), "", ""},
		{"V2 valid query kept (Azure api-version)", url("https://x.openai.azure.com/openai?api-version=2024-02-01"), "", ""},
		{"V2 invalid relative", url("/v1"), codeAIBaseURLInvalid, "base_url"},
		{"V2 invalid scheme", url("ftp://llm.example.com/v1"), codeAIBaseURLInvalid, "base_url"},
		{"V2 invalid userinfo", url("https://user:" + aiSentinel + "@llm.example.com/v1"), codeAIBaseURLInvalid, "base_url"},
		{"V2 invalid fragment", url("https://llm.example.com/v1#" + aiSentinel), codeAIBaseURLInvalid, "base_url"},
		{"V2 invalid missing", url(""), codeAIBaseURLInvalid, "base_url"},
		{"V2 invalid no host", url("https:///v1"), codeAIBaseURLInvalid, "base_url"},
	})
}

func TestAIValidateV3DefaultProvider(t *testing.T) {
	runAIRuleCases(t, []aiRuleCase{
		{"V3 valid default exists with chat", func(c *Config) {}, "", ""},
		{"V3 invalid unknown id", func(c *Config) { c.AI.DefaultProvider = "ghost" }, codeAIDefaultProvider, "ai.default_provider"},
		{"V3 invalid required when enabled", func(c *Config) { c.AI.DefaultProvider = "" }, codeAIDefaultProvider, "ai.default_provider"},
		{"V3 invalid provider lacks chat", setProvider(func(p *ProviderConfig) { p.Capabilities = []string{"summarize", "models", "translate", "transcribe"} }), codeAIDefaultProvider, "ai.default_provider"},
		{"V3 valid when the gateway is off, whatever the reference", func(c *Config) { c.AI.Enabled = false; c.AI.DefaultProvider = "ghost" }, "", ""},
		{"V3 valid default optional with chat off and own providers", func(c *Config) {
			c.AI.DefaultProvider = ""
			c.AI.Capabilities.Chat.Enabled = false
			c.AI.Capabilities.Summarize.Enabled = false
			c.AI.Capabilities.Transcribe.Enabled, c.AI.Capabilities.Transcribe.Provider = true, "main"
		}, "", ""},
		{"V3 valid provider without chat when chat is off", func(c *Config) {
			c.AI.Capabilities.Chat.Enabled, c.AI.Capabilities.Summarize.Enabled = false, false
			c.AI.Providers[0].Capabilities = []string{"transcribe"}
			c.AI.Capabilities.Transcribe.Enabled = true
		}, "", ""},
	})
}

func TestAIValidateV4CapabilityProvider(t *testing.T) {
	second := func(caps ...string) func(*Config) {
		return func(c *Config) {
			c.AI.Providers = append(c.AI.Providers, ProviderConfig{
				ID: "second", Name: "Other", BaseURL: "https://o.example.com/v1", DefaultModel: "m", TokenParam: "max_tokens", MaxTokens: 1, Capabilities: caps,
			})
		}
	}
	runAIRuleCases(t, []aiRuleCase{
		{"V4 valid explicit provider declares the capability", func(c *Config) {
			second("translate")(c)
			c.AI.Capabilities.Translate.Enabled, c.AI.Capabilities.Translate.Provider = true, "second"
		}, "", ""},
		{"V4 invalid explicit provider lacks the capability", func(c *Config) {
			second("chat")(c)
			c.AI.Capabilities.Translate.Provider = "second"
		}, codeAICapProvider, "translate.provider"},
		{"V4 invalid explicit provider unknown", func(c *Config) { c.AI.Capabilities.Transcribe.Provider = "ghost" }, codeAICapProvider, "transcribe.provider"},
		{"V4 valid empty provider, default declares it", func(c *Config) { c.AI.Capabilities.Translate.Enabled = true }, "", ""},
		{"V4 invalid empty provider, default lacks it (enabled)", func(c *Config) {
			c.AI.Providers[0].Capabilities = []string{"chat", "models"}
		}, codeAICapProvider, "summarize.provider"},
		{"V4 valid default lacks it but the capability is off", func(c *Config) {
			c.AI.Providers[0].Capabilities = []string{"chat", "models"}
			c.AI.Capabilities.Summarize.Enabled = false
		}, "", ""},
		{"V4 invalid enabled with no default provider", func(c *Config) {
			c.AI.DefaultProvider = ""
			c.AI.Capabilities.Chat.Enabled = false
			c.AI.Capabilities.Summarize.Enabled = true
		}, codeAICapProvider, "summarize.provider"},
	})
}

func TestAIValidateV5DefaultModel(t *testing.T) {
	runAIRuleCases(t, []aiRuleCase{
		{"V5 valid default in the allowlist", func(c *Config) {}, "", ""},
		{"V5 valid empty allowlist (discovery)", setProvider(func(p *ProviderConfig) { p.Models = nil; p.DefaultModel = "anything" }), "", ""},
		{"V5 valid outside the allowlist with allow_any_model", setProvider(func(p *ProviderConfig) { p.DefaultModel = "x"; p.AllowAnyModel = true }), "", ""},
		{"V5 invalid empty default", setProvider(func(p *ProviderConfig) { p.DefaultModel = "" }), codeAIDefaultModel, "default_model"},
		{"V5 invalid outside the allowlist", setProvider(func(p *ProviderConfig) { p.DefaultModel = "x" }), codeAIDefaultModel, "default_model"},
		{"V5 invalid blank entry in models", setProvider(func(p *ProviderConfig) { p.Models = []string{"m1", " "} }), codeAIDefaultModel, "models[1]"},
	})
}

func TestAIValidateV6KeyConflict(t *testing.T) {
	runAIRuleCases(t, []aiRuleCase{
		{"V6 valid api_key only", func(c *Config) {}, "", ""},
		{"V6 valid api_key_file only", setProvider(func(p *ProviderConfig) { p.APIKey = ""; p.APIKeyFile = "/run/secrets/k" }), "", ""},
		{"V6 valid neither (keyless local server)", setProvider(func(p *ProviderConfig) { p.APIKey = "" }), "", ""},
		{"V6 invalid both", setProvider(func(p *ProviderConfig) { p.APIKeyFile = "/run/secrets/k" }), codeAIKeyConflict, "api_key"},
	})
}

func TestAIValidateV7BYOKAlias(t *testing.T) {
	runAIRuleCases(t, []aiRuleCase{
		{"V7 valid both false", func(c *Config) {}, "", ""},
		{"V7 valid both true", func(c *Config) { c.AI.BYOK.Enabled, c.AI.AllowUserCustomProviders = boolPtr(true), boolPtr(true) }, "", ""},
		{"V7 valid only the alias set", func(c *Config) { c.AI.BYOK.Enabled = nil }, "", ""},
		{"V7 invalid they differ", func(c *Config) { c.AI.BYOK.Enabled, c.AI.AllowUserCustomProviders = boolPtr(true), boolPtr(false) }, codeAIBYOKConflict, "allow_user_custom_providers"},
	})
}

func TestAIValidateV8BYOKPatterns(t *testing.T) {
	pat := func(allowHTTP bool, p ...string) func(*Config) {
		return func(c *Config) { c.AI.BYOK.AllowHTTP, c.AI.BYOK.AllowedBaseURLPatterns = allowHTTP, p }
	}
	runAIRuleCases(t, []aiRuleCase{
		{"V8 valid exact", pat(false, "https://api.openai.com/v1"), "", ""},
		{"V8 valid label wildcard", pat(false, "https://*.groq.com/openai/v1"), "", ""},
		{"V8 valid path wildcard", pat(false, "https://llm.corp.example/**"), "", ""},
		{"V8 valid port", pat(false, "https://llm.corp.example:8443/v1"), "", ""},
		{"V8 valid http with allow_http", pat(true, "http://llm.local/v1"), "", ""},
		{"V8 valid empty list", pat(false), "", ""},
		{"V8 invalid no scheme", pat(false, "api.openai.com/v1"), codeAIBYOKPattern, "allowed_base_url_patterns[0]"},
		{"V8 invalid scheme", pat(false, "ftp://x.example.com"), codeAIBYOKPattern, "allowed_base_url_patterns[0]"},
		{"V8 invalid http without allow_http", pat(false, "http://llm.local/v1"), codeAIBYOKPattern, "allowed_base_url_patterns[0]"},
		{"V8 invalid ** in the host", pat(false, "https://**.example.com/v1"), codeAIBYOKPattern, "allowed_base_url_patterns[0]"},
		{"V8 invalid partial label wildcard", pat(false, "https://a*.example.com/v1"), codeAIBYOKPattern, "allowed_base_url_patterns[0]"},
		{"V8 invalid wildcard-only host", pat(false, "https://*/v1"), codeAIBYOKPattern, "allowed_base_url_patterns[0]"},
		{"V8 invalid ** not last", pat(false, "https://x.example.com/**/v1"), codeAIBYOKPattern, "allowed_base_url_patterns[0]"},
		{"V8 invalid partial path wildcard", pat(false, "https://x.example.com/v*"), codeAIBYOKPattern, "allowed_base_url_patterns[0]"},
		{"V8 invalid userinfo", pat(false, "https://u:p@x.example.com"), codeAIBYOKPattern, "allowed_base_url_patterns[0]"},
		{"V8 invalid query", pat(false, "https://x.example.com/v1?a=b"), codeAIBYOKPattern, "allowed_base_url_patterns[0]"},
		{"V8 invalid port", pat(false, "https://x.example.com:99999/v1"), codeAIBYOKPattern, "allowed_base_url_patterns[0]"},
		{"V8 invalid second entry is named", pat(false, "https://ok.example.com", "nope"), codeAIBYOKPattern, "allowed_base_url_patterns[1]"},
	})
}

func TestAIValidateV9Ranges(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	runAIRuleCases(t, []aiRuleCase{
		{"V9 valid temperature 0", setProvider(func(p *ProviderConfig) { p.Temperature = f(0) }), "", ""},
		{"V9 valid temperature 2", setProvider(func(p *ProviderConfig) { p.Temperature = f(2) }), "", ""},
		{"V9 invalid temperature above 2", setProvider(func(p *ProviderConfig) { p.Temperature = f(2.1) }), codeAIRange, "temperature"},
		{"V9 invalid temperature below 0", setProvider(func(p *ProviderConfig) { p.Temperature = f(-0.1) }), codeAIRange, "temperature"},
		{"V9 valid top_p 1", setProvider(func(p *ProviderConfig) { p.TopP = f(1) }), "", ""},
		{"V9 invalid top_p 0 (exclusive)", setProvider(func(p *ProviderConfig) { p.TopP = f(0) }), codeAIRange, "top_p"},
		{"V9 invalid top_p above 1", setProvider(func(p *ProviderConfig) { p.TopP = f(1.01) }), codeAIRange, "top_p"},
		{"V9 valid max_tokens 131072", setProvider(func(p *ProviderConfig) { p.MaxTokens = 131072 }), "", ""},
		{"V9 invalid max_tokens 131073", setProvider(func(p *ProviderConfig) { p.MaxTokens = 131073 }), codeAIRange, "max_tokens"},
		{"V9 invalid max_tokens negative", setProvider(func(p *ProviderConfig) { p.MaxTokens = -1 }), codeAIRange, "max_tokens"},
		{"V9 valid provider timeout 600s", setProvider(func(p *ProviderConfig) { p.Timeout = Duration(600e9) }), "", ""},
		{"V9 invalid provider timeout 601s", setProvider(func(p *ProviderConfig) { p.Timeout = Duration(601e9) }), codeAIRange, "timeout"},
		{"V9 invalid provider timeout 500ms", setProvider(func(p *ProviderConfig) { p.Timeout = Duration(5e8) }), codeAIRange, "timeout"},
		{"V9 valid request_timeout 600", func(c *Config) { c.AI.RequestTimeoutSeconds, c.AI.MaxStreamSeconds = 600, 600 }, "", ""},
		{"V9 invalid request_timeout 0", func(c *Config) { c.AI.RequestTimeoutSeconds = 0 }, codeAIRange, "request_timeout_seconds"},
		{"V9 invalid request_timeout 601", func(c *Config) { c.AI.RequestTimeoutSeconds = 601 }, codeAIRange, "request_timeout_seconds"},
		{"V9 invalid stream_idle_timeout 601", func(c *Config) { c.AI.StreamIdleTimeoutSeconds = 601 }, codeAIRange, "stream_idle_timeout_seconds"},
		{"V9 invalid transcribe timeout 0", func(c *Config) { c.AI.Capabilities.Transcribe.TimeoutSeconds = 0 }, codeAIRange, "transcribe.timeout_seconds"},
		{"V9 valid max_stream equal to request timeout", func(c *Config) { c.AI.MaxStreamSeconds = c.AI.RequestTimeoutSeconds }, "", ""},
		{"V9 invalid max_stream below request timeout", func(c *Config) { c.AI.MaxStreamSeconds = c.AI.RequestTimeoutSeconds - 1 }, codeAIRange, "max_stream_seconds"},
		{"V9 valid max_context 100", func(c *Config) { c.AI.MaxContextMessages = 100 }, "", ""},
		{"V9 invalid max_context 101", func(c *Config) { c.AI.MaxContextMessages = 101 }, codeAIRange, "max_context_messages"},
		{"V9 valid max_excerpt 20", func(c *Config) { c.AI.Capabilities.Chat.MaxExcerptMessages = 20 }, "", ""},
		{"V9 invalid max_excerpt 21", func(c *Config) { c.AI.Capabilities.Chat.MaxExcerptMessages = 21 }, codeAIRange, "max_excerpt_messages"},
		{"V9 valid segment_seconds 30", func(c *Config) { c.AI.Capabilities.Transcribe.SegmentSeconds = 30 }, "", ""},
		{"V9 invalid segment_seconds 0", func(c *Config) { c.AI.Capabilities.Transcribe.SegmentSeconds = 0 }, codeAIRange, "segment_seconds"},
		{"V9 invalid segment_seconds 31", func(c *Config) { c.AI.Capabilities.Transcribe.SegmentSeconds = 31 }, codeAIRange, "segment_seconds"},
		{"V9 valid max_audio_bytes 25 MiB", func(c *Config) { c.AI.Capabilities.Transcribe.MaxAudioBytes = 26214400 }, "", ""},
		{"V9 invalid max_audio_bytes above 25 MiB", func(c *Config) { c.AI.Capabilities.Transcribe.MaxAudioBytes = 26214401 }, codeAIRange, "max_audio_bytes"},
		{"V9 valid max_chars 10000", func(c *Config) { c.AI.Capabilities.Translate.MaxChars = 10000 }, "", ""},
		{"V9 invalid max_chars 0", func(c *Config) { c.AI.Capabilities.Translate.MaxChars = 0 }, codeAIRange, "translate.max_chars"},
		{"V9 invalid max_chars 10001", func(c *Config) { c.AI.Capabilities.Translate.MaxChars = 10001 }, codeAIRange, "translate.max_chars"},
		{"V9 invalid bucket rate 0", func(c *Config) { c.AI.RateLimits.PerPeer.Rate = 0 }, codeAIRange, "per_peer.rate"},
		{"V9 invalid bucket burst 0", func(c *Config) { c.AI.RateLimits.PerIP.Burst = 0 }, codeAIRange, "per_ip.burst"},
		{"V9 invalid negative concurrent_streams", func(c *Config) { c.AI.RateLimits.PerRoom.ConcurrentStreams = -1 }, codeAIRange, "per_room.concurrent_streams"},
		{"V9 invalid hallucination threshold", func(c *Config) { c.AI.Capabilities.Transcribe.HallucinationFilter.NoSpeechProbThreshold = 1.5 }, codeAIRange, "no_speech_prob_threshold"},
		{"V9 invalid byok port", func(c *Config) { c.AI.BYOK.AllowedPorts = []int{443, 70000} }, codeAIRange, "allowed_ports[1]"},
	})
}

func TestAIValidateV10Enums(t *testing.T) {
	var cases []aiRuleCase
	for _, e := range []string{"", "none", "minimal", "low", "medium", "high", "xhigh", "max"} {
		cases = append(cases, aiRuleCase{fmt.Sprintf("V10 valid reasoning_effort %q", e), setProvider(func(p *ProviderConfig) { p.ReasoningEffort = e }), "", ""})
	}
	cases = append(cases,
		aiRuleCase{"V10 invalid reasoning_effort", setProvider(func(p *ProviderConfig) { p.ReasoningEffort = "extreme" }), codeAIEnum, "reasoning_effort"},
		aiRuleCase{"V10 invalid translate reasoning_effort", func(c *Config) { c.AI.Capabilities.Translate.ReasoningEffort = "extreme" }, codeAIEnum, "translate.reasoning_effort"},
		aiRuleCase{"V10 valid token_param max_tokens", setProvider(func(p *ProviderConfig) { p.TokenParam = "max_tokens" }), "", ""},
		aiRuleCase{"V10 valid token_param max_completion_tokens", setProvider(func(p *ProviderConfig) { p.TokenParam = "max_completion_tokens" }), "", ""},
		aiRuleCase{"V10 invalid token_param", setProvider(func(p *ProviderConfig) { p.TokenParam = "tokens" }), codeAIEnum, "token_param"},
		aiRuleCase{"V10 invalid provider capability", setProvider(func(p *ProviderConfig) { p.Capabilities = []string{"chat", "image"} }), codeAIEnum, "capabilities[1]"},
		aiRuleCase{"V10 invalid expose_upstream_errors", func(c *Config) { c.AI.ExposeUpstreamErrors = "sometimes" }, codeAIEnum, "expose_upstream_errors"},
		aiRuleCase{"V10 valid expose_upstream_errors all", func(c *Config) { c.AI.ExposeUpstreamErrors = "all" }, "", ""},
		aiRuleCase{"V10 invalid room_context", func(c *Config) { c.AI.Capabilities.Chat.RoomContext = "everything" }, codeAIEnum, "room_context"},
		aiRuleCase{"V10 invalid response_format", func(c *Config) { c.AI.Capabilities.Transcribe.ResponseFormat = "mp3" }, codeAIEnum, "response_format"},
	)
	runAIRuleCases(t, cases)
}

func TestAIValidateV11Headers(t *testing.T) {
	hdr := func(name, value string) func(*Config) {
		return setProvider(func(p *ProviderConfig) { p.ExtraHeaders = map[string]Secret{name: Secret(value)} })
	}
	var cases []aiRuleCase
	cases = append(cases,
		aiRuleCase{"V11 valid custom header", hdr("X-Title", aiSentinel), "", ""},
		aiRuleCase{"V11 valid HTTP-Referer", hdr("HTTP-Referer", "https://meet.example.com"), "", ""},
		aiRuleCase{"V11 valid none", setProvider(func(p *ProviderConfig) { p.ExtraHeaders = nil }), "", ""},
		aiRuleCase{"V11 invalid CR in value", hdr("X-Title", "a\rb"+aiSentinel), codeAIHeader, "extra_headers.X-Title"},
		aiRuleCase{"V11 invalid LF in value", hdr("X-Title", "a\nX-Evil: 1"+aiSentinel), codeAIHeader, "extra_headers.X-Title"},
		aiRuleCase{"V11 invalid name with a space", hdr("X Title", "v"), codeAIHeader, "extra_headers"},
		aiRuleCase{"V11 invalid name with CRLF", hdr("X-Title\r\nX-Evil", "v"), codeAIHeader, "extra_headers"},
		aiRuleCase{"V11 invalid duplicate by case", setProvider(func(p *ProviderConfig) {
			p.ExtraHeaders = map[string]Secret{"X-Title": "a", "x-title": "b"}
		}), codeAIHeader, "extra_headers"},
		aiRuleCase{"V11 invalid byok default header", func(c *Config) { c.AI.BYOK.DefaultHeaders = map[string]string{"Host": "evil.example.com"} }, codeAIHeader, "byok.default_headers.Host"},
		aiRuleCase{"V11 valid byok default header", func(c *Config) { c.AI.BYOK.DefaultHeaders = map[string]string{"X-Title": "Aedes"} }, "", ""},
		aiRuleCase{"V11 invalid CRLF in byok default header", func(c *Config) { c.AI.BYOK.DefaultHeaders = map[string]string{"X-Title": "a\r\nb"} }, codeAIHeader, "byok.default_headers.X-Title"},
	)
	for _, name := range append([]string{"AUTHORIZATION", "host", "Content-Length"}, aiForbiddenHeaders...) {
		cases = append(cases, aiRuleCase{"V11 invalid forbidden header " + name, hdr(name, aiSentinel), codeAIHeader, "extra_headers"})
	}
	runAIRuleCases(t, cases)
}

func TestAIValidateV12TranslateLanguages(t *testing.T) {
	runAIRuleCases(t, []aiRuleCase{
		{"V12 valid empty (whole catalogue)", func(c *Config) {}, "", ""},
		{"V12 valid subset", func(c *Config) { c.AI.Capabilities.Translate.Languages = []string{"en", "it", "zh-TW"} }, "", ""},
		{"V12 valid the whole catalogue", func(c *Config) { c.AI.Capabilities.Translate.Languages = TranslateLanguageCodes() }, "", ""},
		{"V12 invalid unknown code", func(c *Config) { c.AI.Capabilities.Translate.Languages = []string{"en", "xx"} }, codeAILanguage, "languages[1]"},
		{"V12 invalid case matters", func(c *Config) { c.AI.Capabilities.Translate.Languages = []string{"EN"} }, codeAILanguage, "languages[0]"},
	})
	if n := len(TranslateLanguageCodes()); n != 35 {
		t.Errorf("the catalogue of [03] 5.2 has 35 codes, got %d", n)
	}
}

func TestAIValidateV13LogContent(t *testing.T) {
	for _, tc := range []struct {
		name     string
		env      []string
		yaml     string
		wantLog  bool
		wantWarn bool
	}{
		{"V13 valid false stays false", nil, "log_content: false", false, false},
		{"V13 invalid true without AEDES_DEV is forced false", nil, "log_content: true", false, true},
		{"V13 invalid true with AEDES_DEV=0 is forced false", list("AEDES_DEV=0"), "log_content: true", false, true},
		{"V13 valid true with AEDES_DEV=1 is kept", list("AEDES_DEV=1"), "log_content: true", true, false},
		{"V13 invalid env override without AEDES_DEV is forced false", list("AEDES_AI_LOG_CONTENT=true"), "enabled: false", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := writeFile(t, "c.yaml", "ai:\n  "+tc.yaml+"\n")
			cfg, warns := mustLoad(t, p, append(tc.env, secretEnv(t))...)
			if cfg.AI.LogContent != tc.wantLog {
				t.Fatalf("log_content = %v", cfg.AI.LogContent)
			}
			if got := hasWarning(warns, LevelWarn, "ai.log_content", "AEDES_DEV=1"); got != tc.wantWarn {
				t.Fatalf("warning = %v, want %v (%v)", got, tc.wantWarn, warns)
			}
		})
	}
}

func TestAIValidateV14InsecureBYOKWarns(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*Config)
		want   []string
	}{
		{"V14 valid secure defaults warn nothing", func(c *Config) {}, nil},
		{"V14 invalid allow_http warns", func(c *Config) { c.AI.BYOK.AllowHTTP = true }, []string{"ai.byok.allow_http"}},
		{"V14 invalid private networks allowed warns", func(c *Config) { c.AI.BYOK.DenyPrivateNetworks = boolPtr(false) }, []string{"ai.byok.deny_private_networks"}},
		{"V14 invalid both warn", func(c *Config) { c.AI.BYOK.AllowHTTP, c.AI.BYOK.DenyPrivateNetworks = true, boolPtr(false) }, []string{"ai.byok.allow_http", "ai.byok.deny_private_networks"}},
		{"V14 provider tls skip verify warns", func(c *Config) { c.AI.Providers[0].TLS.InsecureSkipVerify = true }, []string{"ai.providers[0].tls.insecure_skip_verify"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := aiValidConfig(t)
			tc.mutate(c)
			errs, warns := validate(c)
			if len(errs) != 0 {
				t.Fatalf("a warning rule produced errors: %v", errs)
			}
			var got []string
			for _, w := range warns {
				if w.Level == LevelWarn && strings.HasPrefix(w.Key, "ai.") {
					got = append(got, w.Key)
				}
			}
			if strings.Join(got, ",") != strings.Join(tc.want, ",") {
				t.Fatalf("warnings %v, want %v", got, tc.want)
			}
		})
	}
}

// Every rule above checks its own output for the sentinel; this one runs a configuration that
// breaks many rules at once, through Load, and checks the whole error and warning set.
func TestAIValidateNeverEchoesSecretsThroughLoad(t *testing.T) {
	dir := t.TempDir()
	body := fmt.Sprintf(`ai:
  enabled: true
  default_provider: ghost
  allow_user_custom_providers: true
  byok:
    enabled: false
    allow_http: true
    allowed_base_url_patterns: ["https://%[1]s@x.example.com", "nope-%[1]s"]
    default_headers: {Host: "%[1]s"}
  providers:
    - id: "BAD_%[1]s"
      base_url: "https://u:%[1]s@h.example.com/v1?token=%[1]s#%[1]s"
      api_key: "%[1]s"
      api_key_file: "%[2]s/none"
      default_model: ""
      temperature: 9
      extra_headers: {Authorization: "Bearer %[1]s", "X-A": "a\r\n%[1]s"}
      tls: {insecure_skip_verify: true}
    - id: custom
      base_url: "ftp://h.example.com"
      api_key: "%[1]s"
`, aiSentinel, dir)
	_, warns, err := Load(writeFile(t, "c.yaml", body), []string{secretEnv(t)})
	if err == nil {
		t.Fatal("expected errors")
	}
	text := err.Error()
	for _, w := range warns {
		text += "\n" + w.String()
	}
	if strings.Contains(text, aiSentinel) {
		t.Fatalf("a secret leaked:\n%s", text)
	}
	for _, want := range []string{codeAIIDInvalid, codeAIIDReserved, codeAIBaseURLInvalid, codeAIKeyConflict, codeAIBYOKConflict, codeAIBYOKPattern, codeAIHeader, codeAIRange, codeAIDefaultProvider} {
		if !strings.Contains(text, want) {
			t.Errorf("the combined run did not report %s:\n%s", want, text)
		}
	}
}
