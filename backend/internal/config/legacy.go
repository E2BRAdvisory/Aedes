package config

import (
	"errors"
	"fmt"
	"net"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Migration of the MiroTalk environment variables ([03] section 2.7 and [05]
// Appendix B). It runs when AEDES_COMPAT_MIROTALK_ENV is not "false", after the
// YAML file and before the AEDES_* overrides, and only for keys the YAML does not
// set. Each applied variable is reported as a WARN naming the Aedes key
// (never the value); ignored ones are reported at INFO.

// legacyRule maps one MiroTalk variable.
type legacyRule struct {
	key    string // MiroTalk variable name
	target string // dotted Aedes path; the YAML setting it blocks the mapping
	also   []string
	secret bool // supports KEY_FILE; the value is never echoed

	ignore     string // non-empty: the variable is ignored, this is the reason
	ignoreWarn bool   // report the ignore at WARN instead of INFO
	deferred   bool   // recognised, applied by the AI gateway (P3-T01)

	// apply stores v. A non-empty note means "nothing was applied" and is reported at
	// INFO instead of the usual mapping WARN. nil apply: parse v into target by type.
	apply func(s *state, v string) (note string, err error)
}

func simple(key, target string) legacyRule { return legacyRule{key: key, target: target} }
func secretKey(key, target string) legacyRule {
	return legacyRule{key: key, target: target, secret: true}
}
func ignored(key, reason string) legacyRule { return legacyRule{key: key, ignore: reason} }
func mapEntry(key, mapPath, mapKey string) legacyRule {
	return legacyRule{key: key, target: mapPath + "." + mapKey, apply: func(s *state, v string) (string, error) {
		return "", setMapPath(s, mapPath, mapKey, v)
	}}
}

// minutes parses an integer number of minutes into a Duration field.
func rateMax(key, target string) legacyRule {
	return legacyRule{key: key, target: target + ".max", apply: func(s *state, v string) (string, error) {
		n, err := strconv.Atoi(strings.TrimSpace(v))
		if err != nil || n < 1 || n > 1<<20 {
			return "", errors.New("must be a positive integer")
		}
		l, _ := leafByPath(target + ".max")
		fieldOf(s.cfg, l).SetInt(int64(n))
		lb, _ := leafByPath(target + ".burst")
		fieldOf(s.cfg, lb).SetInt(int64(n)) // the bucket holds as many events as the limit
		return "", nil
	}}
}

// minutes parses an integer number of minutes into a Duration field.
func minutes(key, target string) legacyRule {
	return legacyRule{key: key, target: target, apply: func(s *state, v string) (string, error) {
		n, err := strconv.Atoi(strings.TrimSpace(v))
		if err != nil || n < 0 || n > 1<<20 {
			return "", errors.New("must be an integer number of minutes")
		}
		l, _ := leafByPath(target)
		fieldOf(s.cfg, l).SetInt(int64(time.Duration(n) * time.Minute))
		return "", nil
	}}
}

var rfc1918 = []string{"127.0.0.0/8", "::1/128", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"}

// legacyRules is the table of Appendix B, one entry per MiroTalk variable.
var legacyRules = []legacyRule{
	// server
	{key: "HOST", target: "server.listen", apply: func(s *state, v string) (string, error) {
		_, port := splitListen(s.cfg.Server.Listen)
		s.cfg.Server.Listen = net.JoinHostPort(strings.TrimSpace(v), port)
		return "", nil
	}},
	{key: "PORT", target: "server.listen", apply: func(s *state, v string) (string, error) {
		host, _ := splitListen(s.cfg.Server.Listen)
		port := strings.TrimSpace(v)
		if _, err := parsePort(port); err != nil {
			return "", errors.New("must be a port number")
		}
		s.cfg.Server.Listen = net.JoinHostPort(host, port)
		return "", nil
	}},
	{key: "TRUST_PROXY", target: "server.trusted_proxies", apply: func(s *state, v string) (string, error) {
		if b, err := ParseBool(v); err == nil {
			if !b {
				return "no proxy is trusted", nil
			}
			s.cfg.Server.TrustedProxies = append([]string(nil), rfc1918...)
			s.warn("TRUST_PROXY", "true trusts loopback and the RFC 1918 ranges; list explicit CIDRs in server.trusted_proxies instead")
			return "", nil
		}
		list, err := splitList(v)
		if err != nil {
			return "", err
		}
		for _, e := range list {
			if _, err := parseIPOrCIDR(e); err != nil {
				return "", errors.New("must be true, false or a list of IPs/CIDRs")
			}
		}
		s.cfg.Server.TrustedProxies = list
		return "", nil
	}},
	ignored("NODE_ENV", "not applicable: Aedes is a Go binary"),
	ignored("TZ", "not applicable: timestamps are UTC/ISO"),

	// logs
	{key: "LOGS_DEBUG", target: "log.level", apply: func(s *state, v string) (string, error) {
		b, err := ParseBool(v)
		if err != nil {
			return "", err
		}
		if !b {
			return "debug logging stays off", nil
		}
		s.cfg.Log.Level = "debug"
		return "", nil
	}},
	ignored("LOGS_COLORS", "colours are not used"),
	{key: "LOGS_JSON", target: "log.format", apply: func(s *state, v string) (string, error) {
		b, err := ParseBool(v)
		if err != nil {
			return "", err
		}
		s.cfg.Log.Format = map[bool]string{true: "json", false: "text"}[b]
		return "", nil
	}},
	ignored("LOGS_JSON_PRETTY", "pretty-printing is not supported"),

	// security
	secretKey("JWT_KEY", "auth.secret"),
	simple("JWT_EXP", "auth.jwt.ttl"),
	ignored("SESSION_SECRET", "the cookie key is derived from auth.secret (HKDF)"),
	simple("CORS_ORIGIN", "http.cors.origins"),
	ignored("CORS_METHODS", "methods are fixed per route group"),
	simple("ALLOWED_EMBED_ORIGINS", "http.embed.origins"),
	ignored("IP_WHITELIST_ENABLED", "only gates IP_WHITELIST_ALLOWED"),
	{key: "IP_WHITELIST_ALLOWED", target: "http.ip_allow", apply: func(s *state, v string) (string, error) {
		if on, _ := ParseBool(s.env["IP_WHITELIST_ENABLED"]); !on {
			return "IP_WHITELIST_ENABLED is not true", nil
		}
		list, err := splitList(v)
		if err != nil {
			return "", err
		}
		s.cfg.HTTP.IPAllow = list
		return "", nil
	}},
	{key: "IP_WHITELIST_ALLOW_UNTRUSTED_PROXY", ignore: "forwarded headers are honoured only from server.trusted_proxies", ignoreWarn: true},

	// host protection and users
	simple("HOST_PROTECTED", "access.host_protected"),
	simple("HOST_USER_AUTH", "access.user_auth"),
	secretKey("HOST_USERS", "auth.host_users"),
	rateMax("HOST_MAX_LOGIN_ATTEMPTS", "ratelimit.http.login"),
	minutes("HOST_MIN_LOGIN_BLOCK_TIME", "ratelimit.http.login.window"),
	rateMax("CREATE_ROOM_TOKEN_RATE_LIMIT_MAX", "ratelimit.http.service_tokens"),
	minutes("CREATE_ROOM_TOKEN_RATE_LIMIT_WINDOW_MINUTES", "ratelimit.http.service_tokens.window"),
	simple("PRESENTERS", "auth.presenters"),
	simple("OIDC_AUTH_REQUIRED", "auth.oidc.required"),
	simple("OIDC_LOCK_USERNAME", "auth.oidc.lock_name"),
	simple("OIDC_ALLOW_ROOMS_CREATION_FOR_AUTH_USERS", "access.allow_create_for_auth_users"),

	// STUN / TURN
	{key: "STUN_SERVER_ENABLED", target: "turn.stun_urls", apply: func(s *state, v string) (string, error) {
		b, err := ParseBool(v)
		if err != nil {
			return "", err
		}
		if !b {
			s.cfg.TURN.StunURLs = []string{}
			return "", nil
		}
		return "STUN stays enabled with the configured URLs", nil
	}},
	{key: "STUN_SERVER_URL", target: "turn.stun_urls", apply: func(s *state, v string) (string, error) {
		if on, err := ParseBool(s.env["STUN_SERVER_ENABLED"]); err == nil && !on {
			return "STUN_SERVER_ENABLED is false", nil
		}
		list, err := splitList(v)
		if err != nil {
			return "", err
		}
		s.cfg.TURN.StunURLs = list
		return "", nil
	}},
	ignored("TURN_SERVER_ENABLED", "only gates the other TURN_SERVER_* variables"),
	{key: "TURN_SERVER_URL", target: "turn.turn_urls", apply: func(s *state, v string) (string, error) {
		if !legacyTURNEnabled(s) {
			return "TURN_SERVER_ENABLED is not true", nil
		}
		list, err := splitList(v)
		if err != nil {
			return "", err
		}
		s.cfg.TURN.TURNURLs = list
		return "", nil
	}},
	{key: "TURN_SERVER_USERNAME", apply: refuseStaticTURN},
	{key: "TURN_SERVER_CREDENTIAL", secret: true, apply: refuseStaticTURN},

	// room
	simple("ROOM_MAX_PARTICIPANTS", "room.max_participants"),
	simple("BREAKOUT_ROOMS_ENABLED", "room.breakout.enabled"),
	simple("LOBBY_ENABLED", "room.lobby_default"),
	simple("ROOM_BAN_ENABLED", "room.ban_enabled"),
	simple("CUSTOM_NOISE_SUPPRESSION_DEFAULT", "room.noise_suppression_default"),
	simple("SURVEY_ENABLED", "survey.enabled"),
	simple("SURVEY_URL", "survey.url"),
	simple("REDIRECT_ENABLED", "redirect.enabled"),
	simple("REDIRECT_URL", "redirect.url"),

	// API, webhook, tunnel, integrations
	{key: "API_KEY_SECRET", target: "api.key_secret", also: []string{"api.keys"}, secret: true},
	simple("API_DISABLED", "api.disabled"),
	simple("SHOW_ACTIVE_ROOMS", "api.show_active_rooms"),
	simple("WEBHOOK_ENABLED", "webhook.enabled"),
	simple("WEBHOOK_URL", "webhook.url"),
	simple("NGROK_ENABLED", "tunnel.enabled"),
	secretKey("NGROK_AUTH_TOKEN", "tunnel.authtoken"),
	simple("SLACK_ENABLED", "integrations.slack.enabled"),
	secretKey("SLACK_SIGNING_SECRET", "integrations.slack.signing_secret"),

	// GIF, geoip, e-mail, analytics
	simple("KLIPY_API_ENABLED", "gif.enabled"),
	secretKey("KLIPY_API_KEY", "gif.klipy_key"),
	simple("KLIPY_CONTENT_FILTER", "gif.content_filter"),
	simple("IP_LOOKUP_ENABLED", "geoip.enabled"),
	simple("EMAIL_ALERT", "notify.email.enabled"),
	simple("EMAIL_HOST", "notify.email.smtp.host"),
	simple("EMAIL_PORT", "notify.email.smtp.port"),
	simple("EMAIL_USERNAME", "notify.email.smtp.user"),
	secretKey("EMAIL_PASSWORD", "notify.email.smtp.password"),
	simple("EMAIL_FROM", "notify.email.smtp.from"),
	simple("EMAIL_SEND_TO", "notify.email.to"),
	simple("STATS_ENABLED", "stats.enabled"),
	simple("STATS_SCR", "stats.src"),
	simple("STATS_ID", "stats.website_id"),

	// brand
	simple("BRAND_HTML_INJECTION", "brand.html.injection"),
	simple("UI_LANGUAGE", "brand.default_language"),
	simple("UI_TRANSLATION_MODE", "brand.translation_fallback"),
	mapEntry("APPLE_TOUCH_ICON_PATH", "brand.site", "apple_touch_icon_path"),
	mapEntry("ABOUT_IMAGE_URL", "brand.about", "image_url"),
	mapEntry("LINKEDIN_URL", "brand.about", "linkedin_url"),
	mapEntry("CONTACT_EMAIL", "brand.about", "contact_email"),
	mapEntry("COPYRIGHT_TEXT", "brand.about", "copyright_text"),
	mapEntry("EMAIL_LABEL", "brand.about", "email_label"),
	mapEntry("EMAIL_SUBJECT", "brand.about", "email_subject"),
}

// legacyAIKeys are the CHATGPT_*, CHAT_TRANSLATION_* and WHISPER_* variables.
// They map to the ai section exactly as [03] section 2.7 says, which the AI
// gateway task (P3-T01) implements; until then they are recognised and reported.
var legacyAIKeys = []struct {
	key    string
	secret bool
}{
	{"CHATGPT_ENABLED", false}, {"CHATGPT_BASE_PATH", false}, {"CHATGPT_APIKEY", true}, {"CHATGPT_MODEL", false},
	{"CHATGPT_MAX_TOKENS", false}, {"CHATGPT_TEMPERATURE", false}, {"CHATGPT_REASONING_EFFORT", false},
	{"CHAT_TRANSLATION_ENABLED", false}, {"CHAT_TRANSLATION_BASE_PATH", false}, {"CHAT_TRANSLATION_APIKEY", true},
	{"CHAT_TRANSLATION_MODEL", false}, {"CHAT_TRANSLATION_REASONING_EFFORT", false}, {"CHAT_TRANSLATION_MAX_CHARS", false},
	{"CHAT_TRANSLATION_MAX_TOKENS", false}, {"CHAT_TRANSLATION_RATE_LIMIT", false},
	{"WHISPER_ENABLED", false}, {"WHISPER_BASE_PATH", false}, {"WHISPER_API_KEY", true}, {"WHISPER_MODEL", false},
	{"WHISPER_LANGUAGE", false}, {"WHISPER_SEGMENT_SECONDS", false}, {"WHISPER_MAX_AUDIO_BYTES", false},
}

// legacyFieldFamilies are the variables Appendix B names only by prefix and that map onto a
// typed section: PREFIX_X goes to <target>x when the schema has such a key; otherwise a WARN
// says there is no equivalent. ignore lists the suffixes that are known to be unused.
var legacyFieldFamilies = []struct {
	prefix, target string
	ignore         []string
	ignoreWhy      string
}{
	{"OIDC_", "auth.oidc.", nil, ""},
	{"MATTERMOST_", "integrations.mattermost.", []string{"USERNAME", "PASSWORD"}, "Mattermost uses a token, not a login"},
	{"SENTRY_", "observability.sentry.", nil, ""},
	{"APP_", "brand.app.", nil, ""}, // after APP_SWITCHER_, which legacyMapFamilies claims first
}

// legacyMapFamilies map PREFIX_X to the entry <keyPrefix>x of an open section.
var legacyMapFamilies = []struct{ prefix, mapPath, keyPrefix string }{
	{"APP_SWITCHER_", "brand.app_switcher", ""},
	{"WIDGET_", "brand.widget", ""},
	{"OG_", "brand.og", ""},
	{"SITE_", "brand.site", ""},
	{"WHO_ARE_YOU_", "brand.pages.who_are_you", ""},
	{"SUPPORT_", "brand.about", "support_"},
	{"AUTHOR_", "brand.about", "author_"},
}

// legacyTextSuffixes are the page-text variables Appendix B names only by suffix
// (*_TITLE, *_LABEL, *_DESCRIPTION, *_HEADING). Their destination page is not known, so
// they are reported (WARN, name only) instead of being dropped silently.
var legacyTextSuffixes = []string{"_TITLE", "_LABEL", "_DESCRIPTION", "_HEADING"}

func legacyTURNEnabled(s *state) bool {
	on, _ := ParseBool(s.env["TURN_SERVER_ENABLED"])
	return on
}

func refuseStaticTURN(s *state, _ string) (string, error) {
	if !legacyTURNEnabled(s) {
		return "TURN_SERVER_ENABLED is not true", nil
	}
	return "", errors.New("static TURN credentials are refused: set turn.secret (the coturn use-auth-secret value) and let Aedes issue ephemeral credentials")
}

func splitListen(listen string) (host, port string) {
	h, p, err := net.SplitHostPort(listen)
	if err != nil {
		return "", "8080"
	}
	return h, p
}

// setMapPath sets key in the open section at mapPath.
func setMapPath(s *state, mapPath, key, raw string) error {
	l, ok := leafByPath(mapPath)
	if !ok || !l.Map {
		return fmt.Errorf("internal error: %s is not an open section", mapPath)
	}
	return setMapEntry(s.cfg, l, key, raw)
}

func (s *state) legacyMapped(key, target string) {
	s.warn(key, fmt.Sprintf("legacy MiroTalk env mapped to %s; migrate to config.yaml", target))
}

// applyLegacy implements step 4 of the precedence.
func (s *state) applyLegacy() {
	handled := make(map[string]bool, len(legacyRules)*2)
	for _, r := range legacyRules {
		handled[r.key] = true
		if r.secret {
			handled[r.key+"_FILE"] = true
		}
		s.applyLegacyRule(r)
	}
	for _, a := range legacyAIKeys {
		handled[a.key] = true
		if a.secret {
			handled[a.key+"_FILE"] = true
		}
		s.applyLegacyRule(legacyRule{key: a.key, secret: a.secret, deferred: true})
	}
	for _, r := range legacyButtonRows {
		handled[r.env] = true
		s.applyLegacyButton(r)
	}
	s.applyLegacyFamilies(handled)
}

func (s *state) applyLegacyRule(r legacyRule) {
	if r.ignore != "" || r.deferred {
		if s.env[r.key] == "" && s.env[r.key+"_FILE"] == "" {
			return
		}
		switch {
		case r.deferred:
			s.warn(r.key, "legacy MiroTalk env recognised; the AI settings are applied by the AI gateway, which this build does not include yet")
		case r.ignoreWarn:
			s.warn(r.key, "legacy MiroTalk env ignored: "+r.ignore)
		default:
			s.info(r.key, "legacy MiroTalk env ignored: "+r.ignore)
		}
		return
	}
	v, ok, err := s.lookup(r.key, r.secret)
	if err != nil {
		s.errorf(r.key, "%v", err)
		return
	}
	if !ok {
		return
	}
	for _, t := range append([]string{r.target}, r.also...) {
		if t != "" && s.explicit[t] {
			s.info(r.key, fmt.Sprintf("legacy MiroTalk env ignored: %s is set in the configuration file", t))
			return
		}
	}
	note, err := s.legacyApply(r, v)
	switch {
	case err != nil:
		s.errorf(r.key, "%v", err)
	case note != "":
		s.info(r.key, "legacy MiroTalk env not applied: "+note)
	default:
		s.legacyMapped(r.key, r.target)
	}
}

func (s *state) legacyApply(r legacyRule, v string) (string, error) {
	if r.apply != nil {
		return r.apply(s, v)
	}
	l, ok := leafByPath(r.target)
	if !ok {
		return "", fmt.Errorf("internal error: unknown target %s", r.target)
	}
	if err := setValue(fieldOf(s.cfg, l), v); err != nil {
		return "", err
	}
	return "", nil
}

// applyLegacyFamilies handles the variables that Appendix B names only by prefix or suffix.
// Nothing recognised is dropped silently: a variable of a known family without a destination
// is reported at WARN by name (never by value).
func (s *state) applyLegacyFamilies(handled map[string]bool) {
	names := make([]string, 0, len(s.env))
	for k := range s.env {
		names = append(names, k)
	}
	sort.Strings(names)
	done := map[string]bool{}
	for _, name := range names {
		if handled[name] || s.env[name] == "" || strings.HasPrefix(name, envPrefix) {
			continue
		}
		switch {
		case s.legacyFamily(name, done):
		case strings.HasPrefix(name, "SHOW_"):
			s.warn(name, "legacy MiroTalk SHOW_* variable has no Aedes equivalent yet (see legacy_buttons.go); set the flag under buttons.* in config.yaml")
		case hasAnySuffix(name, legacyTextSuffixes):
			s.warn(name, "legacy MiroTalk page-text variable has no Aedes equivalent yet; set the text under brand.* in config.yaml")
		}
	}
}

func hasAnySuffix(s string, suffixes []string) bool {
	for _, x := range suffixes {
		if strings.HasSuffix(s, x) {
			return true
		}
	}
	return false
}

func (s *state) applyLegacyButton(r legacyButtonRow) {
	if s.env[r.env] == "" {
		return
	}
	mp := "buttons." + r.group
	if s.explicit[mp+"."+r.flag] {
		s.info(r.env, fmt.Sprintf("legacy MiroTalk env ignored: %s.%s is set in the configuration file", mp, r.flag))
		return
	}
	if err := setMapPath(s, mp, r.flag, s.env[r.env]); err != nil {
		s.errorf(r.env, "%v", err)
		return
	}
	s.legacyMapped(r.env, mp+"."+r.flag)
}

// legacyFamily reports whether name belongs to a recognised prefix family (and handles it).
func (s *state) legacyFamily(name string, done map[string]bool) bool {
	for _, f := range legacyMapFamilies {
		rest, ok := strings.CutPrefix(name, f.prefix)
		if !ok || rest == "" {
			continue
		}
		key := f.keyPrefix + strings.ToLower(rest)
		switch {
		case s.explicit[f.mapPath+"."+key]:
			s.info(name, fmt.Sprintf("legacy MiroTalk env ignored: %s.%s is set in the configuration file", f.mapPath, key))
		default:
			if err := setMapPath(s, f.mapPath, key, s.env[name]); err != nil {
				s.errorf(name, "%v", err)
			} else {
				s.legacyMapped(name, f.mapPath+"."+key)
			}
		}
		return true
	}
	for _, f := range legacyFieldFamilies {
		rest, ok := strings.CutPrefix(name, f.prefix)
		if !ok {
			continue
		}
		if contains(f.ignore, rest) {
			s.info(name, "legacy MiroTalk env ignored: "+f.ignoreWhy)
			return true
		}
		base, target := name, f.target+strings.ToLower(rest)
		l, found := leafByPath(target)
		if !found {
			// NAME_FILE of a secret field?
			if b, isFile := strings.CutSuffix(name, "_FILE"); isFile {
				t2 := f.target + strings.ToLower(strings.TrimPrefix(b, f.prefix))
				if l2, f2 := leafByPath(t2); f2 && l2.Secret {
					base, target, l, found = b, t2, l2, true
				}
			}
		}
		if done[base] {
			return true
		}
		done[base] = true
		if !found || l.Map {
			s.warn(name, fmt.Sprintf("legacy MiroTalk env has no Aedes equivalent; set %s* in config.yaml", f.target))
			return true
		}
		if s.explicit[target] {
			s.info(base, fmt.Sprintf("legacy MiroTalk env ignored: %s is set in the configuration file", target))
			return true
		}
		v, ok, err := s.lookup(base, l.Secret)
		if err != nil {
			s.errorf(base, "%v", err)
			return true
		}
		if !ok {
			return true
		}
		if err := setValue(fieldOf(s.cfg, l), v); err != nil {
			s.errorf(base, "%v", err)
			return true
		}
		s.legacyMapped(base, target)
		return true
	}
	return false
}
