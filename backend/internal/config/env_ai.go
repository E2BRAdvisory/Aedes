package config

import (
	"net/textproto"
	"reflect"
	"sort"
	"strings"
)

// Environment overrides of the AI section that need more than the generic leaf walk of env.go
// ([03] section 2.4): per-provider fields addressed by provider id, and the BYOK default
// headers. The scalar keys (AEDES_AI_ENABLED, AEDES_AI_BYOK_ALLOWED_BASE_URL_PATTERNS,
// AEDES_AI_RATE_LIMITS_PER_PEER_RATE, ...) are ordinary leaves.

const (
	envAIProviders      = envPrefix + "AI_PROVIDERS_"
	envAIDefaultHeaders = envPrefix + "AI_BYOK_DEFAULT_HEADERS_"
	envExtraHeaders     = "EXTRA_HEADERS_"
)

// providerField returns the setter of one ProviderConfig field of the given type.
func providerField[T any](sel func(*ProviderConfig) *T) func(*ProviderConfig, string) error {
	return func(p *ProviderConfig, raw string) error { return setValue(reflect.ValueOf(sel(p)).Elem(), raw) }
}

// providerEnvFields are the fields an environment variable may override, keyed by the
// upper-snake-case YAML key. id is not among them (it is the address) and neither is
// api_key_file: NAME_FILE is the generic file indirection and sets api_key itself.
// api_key and extra_headers_<NAME> are handled separately because they are secrets.
var providerEnvFields = map[string]func(*ProviderConfig, string) error{
	"NAME":                     providerField(func(p *ProviderConfig) *string { return &p.Name }),
	"BASE_URL":                 providerField(func(p *ProviderConfig) *string { return &p.BaseURL }),
	"DEFAULT_MODEL":            providerField(func(p *ProviderConfig) *string { return &p.DefaultModel }),
	"SYSTEM_PROMPT":            providerField(func(p *ProviderConfig) *string { return &p.SystemPrompt }),
	"REASONING_EFFORT":         providerField(func(p *ProviderConfig) *string { return &p.ReasoningEffort }),
	"TOKEN_PARAM":              providerField(func(p *ProviderConfig) *string { return &p.TokenParam }),
	"MODELS":                   providerField(func(p *ProviderConfig) *[]string { return &p.Models }),
	"CAPABILITIES":             providerField(func(p *ProviderConfig) *[]string { return &p.Capabilities }),
	"ALLOW_ANY_MODEL":          providerField(func(p *ProviderConfig) *bool { return &p.AllowAnyModel }),
	"TIMEOUT":                  providerField(func(p *ProviderConfig) *Duration { return &p.Timeout }),
	"MAX_TOKENS":               providerField(func(p *ProviderConfig) *int { return &p.MaxTokens }),
	"TEMPERATURE":              providerField(func(p *ProviderConfig) **float64 { return &p.Temperature }),
	"TOP_P":                    providerField(func(p *ProviderConfig) **float64 { return &p.TopP }),
	"TLS_CA_FILE":              providerField(func(p *ProviderConfig) *string { return &p.TLS.CAFile }),
	"TLS_INSECURE_SKIP_VERIFY": providerField(func(p *ProviderConfig) *bool { return &p.TLS.InsecureSkipVerify }),
}

// providerEnvID is the environment spelling of a provider id: upper case, "-" as "_". Ids
// cannot contain "_" (V1), so the mapping is injective.
func providerEnvID(id string) string {
	return strings.ToUpper(strings.ReplaceAll(id, "-", "_"))
}

// envHeaderName turns the NAME of EXTRA_HEADERS_NAME / DEFAULT_HEADERS_NAME into a header
// name: "X_TITLE" -> "X-Title".
func envHeaderName(seg string) string {
	return textproto.CanonicalMIMEHeaderKey(strings.ToLower(strings.ReplaceAll(seg, "_", "-")))
}

// putHeader sets a header in m. Header names are case-insensitive: when the file already
// wrote the name in any spelling ("HTTP-Referer"), its value is replaced and the file's
// spelling kept, so the override never produces a second, differently-cased entry (V11).
func putHeader[V ~string](m map[string]V, name string, val V) {
	found := false
	for k := range m {
		if strings.EqualFold(k, name) {
			m[k], found = val, true
		}
	}
	if !found {
		m[name] = val
	}
}

// validProviderField reports whether f (the part of the variable name after the provider id)
// designates something an override can set.
func validProviderField(f string) bool {
	if f == "API_KEY" || f == "API_KEY_FILE" {
		return true
	}
	if _, ok := providerEnvFields[f]; ok {
		return true
	}
	rest, ok := strings.CutPrefix(f, envExtraHeaders)
	return ok && rest != ""
}

// applyEnvAI applies the overrides that env.go cannot derive from the schema and marks the
// variables it consumed as known (so that the unknown-variable report skips them). It runs
// inside applyEnv, after the generic leaves.
func (s *state) applyEnvAI(known map[string]bool) {
	a := &s.cfg.AI

	// ai.allow_user_custom_providers is the alias of ai.byok.enabled: an environment value for
	// one of them replaces whatever the file said with either spelling (later wins).
	envBYOK, envAlias := s.env[envPrefix+"AI_BYOK_ENABLED"] != "", s.env[envPrefix+"AI_ALLOW_USER_CUSTOM_PROVIDERS"] != ""
	switch {
	case envBYOK && !envAlias:
		a.AllowUserCustomProviders = nil
	case envAlias && !envBYOK:
		a.BYOK.Enabled = nil
	}

	names := make([]string, 0, len(s.env))
	for k := range s.env {
		names = append(names, k)
	}
	sort.Strings(names)

	for _, name := range names {
		if seg, ok := strings.CutPrefix(name, envAIDefaultHeaders); ok && seg != "" {
			known[name] = true
			if s.env[name] == "" {
				continue
			}
			if a.BYOK.DefaultHeaders == nil {
				a.BYOK.DefaultHeaders = map[string]string{}
			}
			putHeader(a.BYOK.DefaultHeaders, envHeaderName(seg), s.env[name])
		}
	}

	ids := make(map[string]int, len(a.Providers)) // env spelling -> index (the first one wins; V1 reports duplicates)
	for i := range a.Providers {
		if _, dup := ids[providerEnvID(a.Providers[i].ID)]; !dup {
			ids[providerEnvID(a.Providers[i].ID)] = i
		}
	}
	keyDone := make(map[int]bool)
	for _, name := range names {
		rest, ok := strings.CutPrefix(name, envAIProviders)
		if !ok || rest == "" || known[name] {
			continue
		}
		idx, field, found := resolveProviderEnv(rest, ids)
		if !found {
			continue // unknown provider or field: left to the unknown-variable report
		}
		known[name] = true
		if idx < 0 {
			s.errorc("ai.providers", "", "env override %s references unknown provider %q", name, strings.ToLower(strings.ReplaceAll(field, "_", "-")))
			continue
		}
		p := &a.Providers[idx]
		path := "ai.providers." + p.ID
		switch {
		case field == "API_KEY" || field == "API_KEY_FILE":
			if keyDone[idx] {
				continue
			}
			keyDone[idx] = true
			base := envAIProviders + providerEnvID(p.ID) + "_API_KEY"
			known[base], known[base+"_FILE"] = true, true
			val, set, err := s.lookup(base, true)
			if err != nil {
				s.errorf(base, "%v", err)
				continue
			}
			if set {
				p.APIKey, p.APIKeyFile = Secret(val), "" // an override replaces api_key_file too
				s.info(path+".api_key", "secret set from environment (value not logged)")
			}
		case strings.HasPrefix(field, envExtraHeaders):
			if s.env[name] == "" {
				continue
			}
			if p.ExtraHeaders == nil {
				p.ExtraHeaders = map[string]Secret{}
			}
			putHeader(p.ExtraHeaders, envHeaderName(strings.TrimPrefix(field, envExtraHeaders)), Secret(s.env[name]))
			s.info(path+".extra_headers", "header set from environment (value not logged)")
		default:
			if s.env[name] == "" {
				continue
			}
			if err := providerEnvFields[field](p, s.env[name]); err != nil {
				s.errorf(name, "%v", err)
			}
		}
	}
}

// resolveProviderEnv splits "<ID>_<FIELD>" (the part after AEDES_AI_PROVIDERS_). Field names
// contain underscores too, so every split whose right side is a valid field is a candidate; a
// configured provider wins. When none matches but a candidate exists and the name does not
// start with a configured id, the provider is unknown: idx is -1 and field carries the id as
// spelled in the variable. found is false when the name is not an override at all.
func resolveProviderEnv(rest string, ids map[string]int) (idx int, field string, found bool) {
	firstUnknown := ""
	for i := range len(rest) {
		if rest[i] != '_' || i == 0 {
			continue
		}
		idKey, f := rest[:i], rest[i+1:]
		if !validProviderField(f) {
			continue
		}
		if n, ok := ids[idKey]; ok {
			return n, f, true
		}
		if firstUnknown == "" {
			firstUnknown = idKey
		}
	}
	// A split that names no configured provider is a mistake in the id, unless the name starts
	// with a configured provider's id: then the field is the typo, and the variable is simply
	// unknown (reported by the generic check, without inventing a provider).
	for idKey := range ids {
		if strings.HasPrefix(rest, idKey+"_") {
			return 0, "", false
		}
	}
	if firstUnknown != "" {
		return -1, firstUnknown, true
	}
	return 0, "", false
}
