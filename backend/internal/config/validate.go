package config

import (
	"errors"
	"fmt"
	"math"
	"net"
	"net/netip"
	"net/url"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Secret strength policy.
const (
	// minAuthSecretBytes is the minimum length of auth.secret (the HKDF root).
	minAuthSecretBytes = 32
	// minTokenSecretBytes is the minimum length of the other shared secrets (API keys, webhook, metrics token).
	minTokenSecretBytes = 16
	// minBcryptCost is the lowest accepted cost of a configured bcrypt hash.
	minBcryptCost = 10
	// maxBcryptCost is the highest: the hash of a room password is compared in the bcrypt worker pool of the process (four
	// workers), and a cost of 31 would keep one of them busy for hours per guess. It is the ceiling of auth.checkHashCost.
	maxBcryptCost = 16
)

// placeholders are values copied from templates and documentation. Matching is
// case-insensitive and by substring.
var placeholders = []string{
	"changeme", "change-me", "change_me", "replace-me", "replaceme",
	"mirotalkp2p_default_secret", // MiroTalk's JWT_KEY / API_KEY_SECRET default
	"mirotalk",                   // any other template value that carries the product name
	"youropenaiapikey",           // MiroTalk's CHATGPT_APIKEY template value
	"default_secret", "your-secret", "your_secret", "yoursecret",
}

// weakPasswords are refused as host-user passwords (MiroTalk ships username/password).
var weakPasswords = map[string]bool{
	"password": true, "passw0rd": true, "changeme": true, "admin": true, "secret": true,
	"123456": true, "1234567": true, "12345678": true, "123456789": true, "111111": true,
	"qwerty": true, "letmein": true, "welcome": true, "abc123": true, "username": true, "test": true,
}

var (
	logLevels   = []string{"debug", "info", "warn", "error"}
	logFormats  = []string{"json", "text"}
	accessModes = []string{"open", "password", "jwt", "oidc"}
	activeAuths = []string{"public", "required"}
	// compressionModes: [02] 1.6.
	compressionModes = []string{"disabled", "no_context_takeover"}
	langPattern      = regexp.MustCompile(`^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$`)
	shortNameRe      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`)
	iceSchemeSet     = []string{"stun", "stuns", "turn", "turns"}
)

type validator struct {
	errs  []error
	warns []Warning
}

func (v *validator) errorf(p, format string, args ...any) {
	v.errs = append(v.errs, &FieldError{Path: p, Msg: fmt.Sprintf(format, args...)})
}

func (v *validator) warnf(p, format string, args ...any) {
	v.warns = append(v.warns, Warning{Level: LevelWarn, Key: p, Msg: fmt.Sprintf(format, args...)})
}

func (v *validator) infof(p, format string, args ...any) {
	v.warns = append(v.warns, Warning{Level: LevelInfo, Key: p, Msg: fmt.Sprintf(format, args...)})
}

// validate checks the whole configuration and returns every problem found.
func validate(c *Config) ([]error, []Warning) {
	v := &validator{}
	v.server(c)
	v.log(c)
	v.http(c)
	v.auth(c)
	v.access(c)
	v.turn(c)
	v.room(c)
	v.signaling(c)
	v.rateLimit(c)
	v.api(c)
	v.webhook(c)
	v.integrations(c)
	v.notify(c)
	v.gif(c)
	v.ai(c)
	v.geoip(c)
	v.observability(c)
	v.links(c)
	v.brand(c)
	v.buttons(c)
	v.placeholders(c)
	v.unsupported(c)
	return v.errs, v.warns
}

// unsupported warns about the keys the schema carries that nothing reads yet: setting one
// of them to a non-default value has no effect, and the operator must know. The owners
// are the tasks that will read them (OIDC redirect hosts and the TURN realm: Phase 3
// wiring; ai.hot_reload_poll_seconds: P3-T01). The schema keeps the keys.
func (v *validator) unsupported(c *Config) {
	const msg = "set but not yet supported: it has no effect in this version"
	d := Default()
	if len(c.Auth.OIDC.AllowedRedirectHosts) != len(d.Auth.OIDC.AllowedRedirectHosts) {
		v.warnf("auth.oidc.allowed_redirect_hosts", "%s", msg)
	}
	if c.TURN.Realm != d.TURN.Realm {
		v.warnf("turn.realm", "%s", msg)
	}
	if c.AI.HotReloadPollSeconds != d.AI.HotReloadPollSeconds {
		v.warnf("ai.hot_reload_poll_seconds", "%s", msg)
	}
	// Read by nobody: a ban is keyed by the install id and the verified identity (room.ban_by_ip is for a later
	// release), and the noise-suppression default is a client setting the server does not announce yet.
	if c.Room.BanByIP != d.Room.BanByIP {
		v.warnf("room.ban_by_ip", "%s", msg)
	}
	if c.Room.NoiseSuppressionDefault != d.Room.NoiseSuppressionDefault {
		v.warnf("room.noise_suppression_default", "%s", msg)
	}
}

// ShutdownTimeoutFullFlush is the smallest server.shutdown_timeout at which the hubs (6/10 of it, cmd/server shutdown.go)
// can wait the 1 s flush of [02] 4.8 and keep a margin of half a second. Below it the flush is shortened and Load warns.
const ShutdownTimeoutFullFlush = 2500 * time.Millisecond

// MaxParticipantsCeiling is the highest room.max_participants Load accepts (see validator.room).
const MaxParticipantsCeiling = 64

// Validate runs the validation rules on a configuration built in code (tests, tools).
// Load already calls it.
func Validate(c *Config) error {
	errs, _ := validate(c)
	if len(errs) == 0 {
		return nil
	}
	return &Error{Errs: errs}
}

func (v *validator) server(c *Config) {
	s := &c.Server
	if _, port, err := net.SplitHostPort(s.Listen); err != nil {
		v.errorf("server.listen", "must be host:port (got %q)", s.Listen)
	} else if _, perr := parsePort(port); perr != nil {
		v.errorf("server.listen", "invalid port in %q", s.Listen)
	}
	if s.PublicURL != "" {
		if err := checkURL(s.PublicURL, "http", "https"); err != nil {
			v.errorf("server.public_url", "%v", err)
		} else if u, _ := url.Parse(s.PublicURL); u.RawQuery != "" {
			v.errorf("server.public_url", "must not contain a query")
		}
	}
	if (s.TLS.CertFile == "") != (s.TLS.KeyFile == "") {
		v.errorf("server.tls", "cert_file and key_file must be set together")
	}
	v.addrList("server.trusted_proxies", s.TrustedProxies)
	if s.ShutdownTimeout <= 0 {
		v.errorf("server.shutdown_timeout", "must be positive")
	} else if s.ShutdownTimeout.Std() < ShutdownTimeoutFullFlush {
		v.warnf("server.shutdown_timeout", "below %s the rooms (6/10 of it) cannot wait the full 1 s between session.shutdown and the close: the wait is shortened, and reconnecting clients get less time to be told", ShutdownTimeoutFullFlush)
	}
}

func parsePort(p string) (int, error) {
	n := 0
	if p == "" {
		return 0, fmt.Errorf("empty port")
	}
	for _, r := range p {
		if r < '0' || r > '9' {
			return 0, fmt.Errorf("non-numeric port")
		}
		n = n*10 + int(r-'0')
		if n > 65535 {
			return 0, fmt.Errorf("port out of range")
		}
	}
	return n, nil
}

func (v *validator) log(c *Config) {
	if !contains(logLevels, c.Log.Level) {
		v.errorf("log.level", "must be one of %s (got %q)", strings.Join(logLevels, ", "), c.Log.Level)
	}
	if !contains(logFormats, c.Log.Format) {
		v.errorf("log.format", "must be one of %s (got %q)", strings.Join(logFormats, ", "), c.Log.Format)
	}
}

func (v *validator) http(c *Config) {
	for i, o := range c.HTTP.CORS.Origins {
		if err := checkOrigin(o); err != nil {
			v.errorf(fmt.Sprintf("http.cors.origins[%d]", i), "%v", err)
		}
	}
	for i, o := range c.HTTP.Embed.Origins {
		if o == "*" {
			v.errorf(fmt.Sprintf("http.embed.origins[%d]", i), "\"*\" is not allowed: list the embedding origins explicitly")
			continue
		}
		if err := checkOrigin(o); err != nil {
			v.errorf(fmt.Sprintf("http.embed.origins[%d]", i), "%v", err)
		}
	}
	v.addrList("http.ip_allow", c.HTTP.IPAllow)
}

func (v *validator) auth(c *Config) {
	a := &c.Auth
	if a.Secret == "" {
		v.errorf("auth.secret", "required (at least %d bytes of random data, e.g. `openssl rand -hex 32`)", minAuthSecretBytes)
	} else if msg := weakness(a.Secret.Reveal(), minAuthSecretBytes); msg != "" {
		v.errorf("auth.secret", "%s (generate one with `openssl rand -hex 32`)", msg)
	}
	if a.JWT.Audience == "" {
		v.errorf("auth.jwt.audience", "must not be empty (default \"aedes\")")
	}
	if a.JWT.TTL <= 0 {
		v.errorf("auth.jwt.ttl", "must be positive")
	}
	if a.Token.MaxTTL <= 0 {
		v.errorf("auth.token.max_ttl", "must be positive")
	} else if a.JWT.TTL > a.Token.MaxTTL {
		v.errorf("auth.jwt.ttl", "must not exceed auth.token.max_ttl (%s)", a.Token.MaxTTL)
	}
	if a.JWT.JWKSURL != "" {
		if err := checkURL(a.JWT.JWKSURL, "https", "http"); err != nil {
			v.errorf("auth.jwt.jwks_url", "%v", err)
		}
	}
	for i, p := range a.Presenters {
		if strings.TrimSpace(p) == "" {
			v.errorf(fmt.Sprintf("auth.presenters[%d]", i), "must not be empty")
		}
	}
	seen := map[string]bool{}
	for i, u := range a.HostUsers {
		p := fmt.Sprintf("auth.host_users[%d]", i)
		switch {
		case u.Username == "":
			v.errorf(p+".username", "required")
		case seen[strings.ToLower(u.Username)]:
			v.errorf(p+".username", "duplicate username %q", u.Username)
		default:
			seen[strings.ToLower(u.Username)] = true
		}
		pw := u.Password.Reveal()
		switch {
		case pw == "":
			v.errorf(p+".password", "required")
		case isBcrypt(pw):
			// A hash: nothing to judge.
		//aedes:allow-secret-compare startup validation of the operator's own configuration against the well-known default pair; both sides are local, no remote party can time it
		case u.Username == "username" && pw == "password":
			v.errorf(p, "default host credentials (username/password) are refused")
		//aedes:allow-secret-compare startup validation: a configured host password equal to its own username is refused; both sides are local, no remote party can time it
		case weakPasswords[strings.ToLower(pw)] || strings.EqualFold(pw, u.Username):
			v.errorf(p+".password", "weak or default password refused")
		}
		for j, r := range u.AllowedRooms {
			if err := CheckRoomGlob(r); err != nil {
				v.errorf(fmt.Sprintf("%s.allowed_rooms[%d]", p, j), "%v", err)
			}
		}
	}
	o := &a.OIDC
	v.oidcLists(o)
	if o.Enabled {
		if o.Issuer == "" {
			v.errorf("auth.oidc.issuer", "required when auth.oidc.enabled")
		} else if err := checkURL(o.Issuer, "https", "http"); err != nil {
			v.errorf("auth.oidc.issuer", "%v", err)
		}
		if o.ClientID == "" {
			v.errorf("auth.oidc.client_id", "required when auth.oidc.enabled")
		}
		if o.ClientSecret == "" {
			v.errorf("auth.oidc.client_secret", "required when auth.oidc.enabled")
		}
		if o.RedirectURL == "" {
			v.errorf("auth.oidc.redirect_url", "required when auth.oidc.enabled")
		} else if err := checkURL(o.RedirectURL, "https", "http"); err != nil {
			v.errorf("auth.oidc.redirect_url", "%v", err)
		}
		if len(o.Scopes) == 0 || !contains(o.Scopes, "openid") {
			v.errorf("auth.oidc.scopes", "must include \"openid\"")
		}
	}
}

func (v *validator) access(c *Config) {
	a := &c.Access
	v.modes("access.default.mode", a.Default.Mode)
	if len(a.Default.Mode) == 0 {
		v.errorf("access.default.mode", "must not be empty (use [open])")
	}
	if contains(a.Default.Mode, "password") {
		v.errorf("access.default.mode", "the password mode needs a password_hash: use a rule with password_hash, not the default")
	}
	needsHosts := a.HostProtected || a.UserAuth
	if needsHosts && len(c.Auth.HostUsers) == 0 && !c.Auth.OIDC.Enabled {
		v.errorf("access.host_protected", "host_protected/user_auth need auth.host_users or auth.oidc")
	}
	for i, r := range a.Rules {
		p := fmt.Sprintf("access.rules[%d]", i)
		if r.Match == "" {
			v.errorf(p+".match", "required (a glob on the room id, e.g. \"board-*\")")
		} else if err := CheckRoomGlob(r.Match); err != nil {
			v.errorf(p+".match", "%v", err)
		}
		v.modes(p+".mode", r.Mode)
		if len(r.Mode) == 0 {
			v.errorf(p+".mode", "must not be empty")
		}
		switch {
		case contains(r.Mode, "password") && r.PasswordHash == "":
			v.errorf(p+".password_hash", "required for the password mode (a bcrypt hash, e.g. from `htpasswd -nbBC 12 x <password>`)")
		case r.PasswordHash != "":
			if err := checkBcryptHash(r.PasswordHash.Reveal()); err != nil {
				v.errorf(p+".password_hash", "%v", err)
			} else if !contains(r.Mode, "password") {
				v.warnf(p+".password_hash", "set but mode does not include password: ignored")
			}
		}
		if contains(r.Mode, "oidc") && !c.Auth.OIDC.Enabled {
			v.errorf(p+".mode", "oidc mode needs auth.oidc.enabled")
		}
	}
	if contains(a.Default.Mode, "oidc") && !c.Auth.OIDC.Enabled {
		v.errorf("access.default.mode", "oidc mode needs auth.oidc.enabled")
	}
}

// CheckRoomGlob checks a room-id glob (access.rules[].match, auth.host_users[].allowed_rooms)
// the way the room matcher reads it: '*' is the only wildcard and every other
// byte is literal. '?', '[' and '\\' are refused because a pattern written with
// the path.Match meaning would never match here, and a rule meant to restrict a
// room would silently fall through to the default. An empty pattern is the
// caller's to judge.
func CheckRoomGlob(pattern string) error {
	if strings.ContainsAny(pattern, `?[\`) {
		return errors.New("only '*' is a wildcard in a room glob ('?', '[' and '\\' are not supported)")
	}
	return nil
}

func (v *validator) modes(p string, modes []string) {
	for i, m := range modes {
		if !contains(accessModes, m) {
			v.errorf(fmt.Sprintf("%s[%d]", p, i), "unknown mode %q (one of %s)", m, strings.Join(accessModes, ", "))
		}
	}
}

func (v *validator) turn(c *Config) {
	t := &c.TURN
	for i, u := range t.StunURLs {
		if err := checkICEURL(u, "stun", "stuns"); err != nil {
			v.errorf(fmt.Sprintf("turn.stun_urls[%d]", i), "%v", err)
		}
	}
	for i, u := range t.TURNURLs {
		if err := checkICEURL(u, "turn", "turns"); err != nil {
			v.errorf(fmt.Sprintf("turn.turn_urls[%d]", i), "%v", err)
		}
	}
	if len(t.TURNURLs) > 0 {
		if t.Secret == "" {
			v.errorf("turn.secret", "required when turn.turn_urls is set (coturn use-auth-secret; static credentials are not supported)")
		} else if msg := weakness(t.Secret.Reveal(), minTokenSecretBytes); msg != "" {
			v.errorf("turn.secret", "%s", msg)
		}
	}
	// [01] 4.4: default 12 h, bounded 5 min - 24 h.
	if t.CredentialTTL < Duration(5*time.Minute) || t.CredentialTTL > Duration(24*time.Hour) {
		v.errorf("turn.credential_ttl", "must be between 5m and 24h")
	}
	if t.ForceRelay && len(t.TURNURLs) == 0 {
		v.errorf("turn.force_relay", "needs turn.turn_urls (no relay candidates otherwise)")
	}
}

func (v *validator) room(c *Config) {
	r := &c.Room
	// 64 is a hard ceiling, not a taste: the worst-case room.joined of a room of 64 members (every feature at its
	// limit, backend/internal/room/joined_budget_test.go TestRoomJoinedWorstCaseStaysUnderTheOutboundLimit) still fits
	// the 1 MiB outbound frame with the margin that test asserts, and the snapshot grows with the member count.
	// TestRoomMaxParticipantsCeilingMatchesTheJoinedBudget pins the number.
	v.intRange("room.max_participants", r.MaxParticipants, 1, MaxParticipantsCeiling)
	if r.MaxParticipants > 8 {
		v.warnf("room.max_participants", "%d exceeds the practical full-mesh limit of 8; uplink grows with N-1 streams per client", r.MaxParticipants)
	}
	v.intRange("room.max_active_rooms", r.MaxActiveRooms, 0, 1_000_000)
	v.positive("room.idle_ttl", r.IdleTTL)
	v.positive("room.reaper_interval", r.ReaperInterval)
	v.nonNegative("room.time_limit", r.TimeLimit)
	v.nonNegative("room.max_duration", r.MaxDuration)
	v.intRange("room.bans_max", r.BansMax, 0, 100_000)
	v.intRange("room.hub_queue", r.HubQueue, 16, 1<<20)
	v.intRange("room.polls.max", r.Polls.Max, 0, 1000)              // 0 is the quota of the protocol (20); a larger value is brought back to it by the hub
	v.intRange("room.polls.options_max", r.Polls.OptionsMax, 2, 10) // [02] 5.15: 2..10 options
	v.intRange("room.breakout.max_rooms", r.Breakout.MaxRooms, 1, 200)
	v.intRange("room.breakout.max_minutes", r.Breakout.MaxMinutes, 1, 24*60)
	v.intRange("room.annotations.max_shapes", r.Annotations.MaxShapes, 1, 100_000)
	v.intRange("room.annotations.max_texts", r.Annotations.MaxTexts, 1, 100_000)
	// Larger values than the protocol quotas (5000 objects, 512 KiB, 16 MiB) are accepted and brought back to them by the hub.
	v.intRange("room.whiteboard.max_objects", r.Whiteboard.MaxObjects, 1, 1_000_000)
	v.intRange("room.whiteboard.max_object_bytes", r.Whiteboard.MaxObjectBytes, 1024, 1<<30)
	v.intRange("room.whiteboard.max_bytes", r.Whiteboard.MaxBytes, 1024, 1<<31-1)
	if r.Whiteboard.MaxObjectBytes > r.Whiteboard.MaxBytes {
		v.errorf("room.whiteboard.max_object_bytes", "must not exceed room.whiteboard.max_bytes")
	}
	if r.TimeLimit > 0 && r.MaxDuration > 0 && r.TimeLimit > r.MaxDuration {
		v.errorf("room.time_limit", "must not exceed room.max_duration")
	}
}

func (v *validator) signaling(c *Config) {
	s := &c.Signaling
	if !contains(compressionModes, s.Compression) {
		v.errorf("signaling.compression", "must be one of %s (got %q)", strings.Join(compressionModes, ", "), s.Compression)
	}
	v.positive("signaling.ping_interval", s.PingInterval)
	v.positive("signaling.pong_timeout", s.PongTimeout)
	v.positive("signaling.write_timeout", s.WriteTimeout)
	v.nonNegative("signaling.resume_grace", s.ResumeGrace)
	v.intRange("signaling.outbound_queue.messages", s.OutboundQueue.Messages, 1, 1<<20)
	v.intRange("signaling.outbound_queue.bytes", s.OutboundQueue.Bytes, 1024, 1<<30)
	v.intRange("signaling.max_frame_bytes", s.MaxFrameBytes, 1024, 64<<20)
	v.intRange("signaling.max_conns_per_ip", s.MaxConnsPerIP, 0, 1<<20)
	for i, o := range s.AllowedOrigins {
		if err := checkOrigin(o); err != nil || o == "*" {
			v.errorf(fmt.Sprintf("signaling.allowed_origins[%d]", i), "must be an explicit origin such as https://example.com")
		}
	}
}

func (v *validator) rateLimit(c *Config) {
	h := &c.RateLimit.HTTP
	classes := []struct {
		name string
		rate Rate
	}{
		{"login", h.Login}, {"connect_token", h.ConnectToken}, {"service_tokens", h.ServiceTokens},
		{"api", h.API}, {"gif", h.GIF}, {"is_room_active", h.IsRoomActive}, {"test", h.Test}, {"ws_upgrade", h.WSUpgrade},
	}
	for _, cl := range classes {
		p := "ratelimit.http." + cl.name
		if cl.rate.Max < 1 {
			v.errorf(p+".max", "must be at least 1")
		}
		if cl.rate.Window <= 0 {
			v.errorf(p+".window", "must be positive")
		}
		if cl.rate.Burst < 1 {
			v.errorf(p+".burst", "must be at least 1")
		}
	}
	w := &c.RateLimit.WS
	v.intRange("ratelimit.ws.bytes_per_second", w.BytesPerSecond, 1, 1<<30)
	v.intRange("ratelimit.ws.burst_bytes", w.BurstBytes, 1, 1<<30)
	v.intRange("ratelimit.ws.violations_max", w.ViolationsMax, 1, 1<<20)
	v.positive("ratelimit.ws.violation_window", w.ViolationWindow)
}

func (v *validator) api(c *Config) {
	a := &c.API
	if !contains(activeAuths, a.ActiveRoomsAuth) {
		v.errorf("api.active_rooms_auth", "must be one of %s (got %q)", strings.Join(activeAuths, ", "), a.ActiveRoomsAuth)
	}
	seen := map[string]bool{}
	for i, k := range a.Keys {
		p := fmt.Sprintf("api.keys[%d]", i)
		switch {
		case !shortNameRe.MatchString(k.Name):
			v.errorf(p+".name", "required, letters, digits, '.', '_' or '-' (max 63)")
		case seen[k.Name]:
			v.errorf(p+".name", "duplicate key name %q", k.Name)
		default:
			seen[k.Name] = true
		}
		if k.Key == "" {
			v.errorf(p+".key", "required")
		} else if msg := weakness(k.Key.Reveal(), minTokenSecretBytes); msg != "" {
			// The spec asks for neither a minimum length nor entropy for API keys: only
			// placeholders and known defaults are errors (validator.placeholders).
			v.warnf(p+".key", "%s", msg)
		}
	}
	if a.Enabled && len(a.Keys) == 0 {
		v.infof("api.keys", "the REST API is enabled but no API key is configured: key-protected endpoints reject every request")
	}
}

// webhookEvents is the closed set of webhook.events ([04] webhooks). It is a copy of
// webhook.AllEvents (config cannot import webhook); a test keeps the two equal.
var webhookEvents = []string{"join", "disconnect", "room.created", "room.closed", "recording.started"}

func (v *validator) webhook(c *Config) {
	w := &c.Webhook
	if w.Enabled {
		if w.URL == "" {
			v.errorf("webhook.url", "required when webhook.enabled")
		} else if err := checkURL(w.URL, "https", "http"); err != nil {
			v.errorf("webhook.url", "%v", err)
		}
		if w.Secret == "" {
			v.errorf("webhook.secret", "required when webhook.enabled (it signs every delivery)")
		} else if msg := weakness(w.Secret.Reveal(), minTokenSecretBytes); msg != "" {
			v.errorf("webhook.secret", "%s", msg)
		}
		if len(w.Events) == 0 {
			v.errorf("webhook.events", "must list at least one event")
		}
	}
	for i, e := range w.Events {
		if !contains(webhookEvents, e) {
			v.errorf(fmt.Sprintf("webhook.events[%d]", i), "unknown event (allowed: %s)", strings.Join(webhookEvents, ", "))
		}
	}
	v.positive("webhook.timeout", w.Timeout)
	v.intRange("webhook.max_attempts", w.MaxAttempts, 1, 20)
	v.intRange("webhook.queue_size", w.QueueSize, 1, 1_000_000)
	v.intRange("webhook.workers", w.Workers, 1, 256)
}

func (v *validator) integrations(c *Config) {
	s := &c.Integrations.Slack
	if s.Enabled {
		if s.SigningSecret == "" {
			v.errorf("integrations.slack.signing_secret", "required when integrations.slack.enabled")
		} else if msg := weakness(s.SigningSecret.Reveal(), minTokenSecretBytes); msg != "" {
			v.errorf("integrations.slack.signing_secret", "%s", msg)
		}
	}
	m := &c.Integrations.Mattermost
	if m.Enabled {
		if m.ServerURL == "" {
			v.errorf("integrations.mattermost.server_url", "required when integrations.mattermost.enabled")
		} else if err := checkURL(m.ServerURL, "https", "http"); err != nil {
			v.errorf("integrations.mattermost.server_url", "%v", err)
		} else if m.Secure && !strings.HasPrefix(m.ServerURL, "https://") {
			v.errorf("integrations.mattermost.server_url", "must be https while integrations.mattermost.secure is true")
		}
		if m.Token == "" {
			v.errorf("integrations.mattermost.token", "required when integrations.mattermost.enabled")
		}
	}
}

func (v *validator) notify(c *Config) {
	e := &c.Notify.Email
	if !e.Enabled {
		return
	}
	if e.SMTP.Host == "" {
		v.errorf("notify.email.smtp.host", "required when notify.email.enabled")
	}
	v.intRange("notify.email.smtp.port", e.SMTP.Port, 1, 65535)
	if e.SMTP.From == "" {
		v.errorf("notify.email.smtp.from", "required when notify.email.enabled")
	}
	if len(e.To) == 0 {
		v.errorf("notify.email.to", "at least one recipient is required when notify.email.enabled")
	}
	for i, a := range append([]string{e.SMTP.From}, e.To...) {
		if a != "" && (strings.ContainsAny(a, "\r\n") || !strings.Contains(a, "@")) {
			p := "notify.email.to"
			if i == 0 {
				p = "notify.email.smtp.from"
			}
			v.errorf(p, "invalid email address")
		}
	}
}

// gifContentFilters is KLIPY's vocabulary for content_filter (internal/gif refuses the same).
var gifContentFilters = []string{"off", "low", "medium", "high"}

func (v *validator) gif(c *Config) {
	g := &c.GIF
	if g.Enabled && g.KlipyKey == "" {
		v.errorf("gif.klipy_key", "required when gif.enabled")
	}
	v.intRange("gif.limit", g.Limit, 1, 50) // [04] GifLimit: 1..50
	if g.ContentFilter == "" {
		v.errorf("gif.content_filter", "must not be empty")
	} else if !contains(gifContentFilters, strings.ToLower(g.ContentFilter)) {
		v.errorf("gif.content_filter", "must be one of %s (got %q)", strings.Join(gifContentFilters, ", "), g.ContentFilter)
	}
}

func (v *validator) geoip(c *Config) {
	g := &c.GeoIP
	if g.Enabled {
		if !strings.Contains(g.URLTemplate, "{ip}") {
			v.errorf("geoip.url_template", "must contain {ip}")
		} else if err := checkURL(strings.ReplaceAll(g.URLTemplate, "{ip}", "192.0.2.1"), "https", "http"); err != nil {
			v.errorf("geoip.url_template", "%v", err)
		}
	}
	v.positive("geoip.timeout", g.Timeout)
	v.nonNegative("geoip.cache_ttl", g.CacheTTL)
}

func (v *validator) observability(c *Config) {
	m := &c.Observability.Metrics
	if m.Enabled {
		if m.Listen != "" {
			if _, _, err := net.SplitHostPort(m.Listen); err != nil {
				v.errorf("observability.metrics.listen", "must be host:port")
			}
		}
		if m.Token == "" && !isLoopbackListen(m.Listen) {
			v.errorf("observability.metrics.token", "required when metrics are enabled on the main listener or a non-loopback address")
		} else if m.Token != "" {
			if msg := weakness(m.Token.Reveal(), minTokenSecretBytes); msg != "" {
				v.errorf("observability.metrics.token", "%s", msg)
			}
		}
	}
	s := &c.Observability.Sentry
	if s.Enabled && s.DSN == "" {
		v.errorf("observability.sentry.dsn", "required when observability.sentry.enabled")
	}
	if s.TracesSampleRate < 0 || s.TracesSampleRate > 1 || math.IsNaN(s.TracesSampleRate) {
		v.errorf("observability.sentry.traces_sample_rate", "must be between 0 and 1")
	}
	if s.DSN != "" {
		if err := checkSentryDSN(s.DSN.Reveal()); err != nil {
			v.errorf("observability.sentry.dsn", "%v", err) // never echoes the value: it carries the key
		}
	}
	if s.Environment != "" && !sentryEnvRe.MatchString(s.Environment) {
		v.errorf("observability.sentry.environment", "must be 1-64 characters of letters, digits, '.', '_' or '-'")
	}
	if err := checkBrowserDSN(*s); err != nil { // P6-T12: the public DSN of the web app's reporter
		v.errorf("observability.sentry.browser_dsn", "%v", err)
	}
}

func (v *validator) links(c *Config) {
	for name, l := range map[string]LinkConfig{"survey": c.Survey, "redirect": c.Redirect} {
		if l.Enabled {
			if l.URL == "" {
				v.errorf(name+".url", "required when %s.enabled", name)
			} else if err := checkURL(l.URL, "https", "http"); err != nil {
				v.errorf(name+".url", "%v", err)
			}
		}
	}
	if st := c.Stats; st.Enabled {
		if err := checkURL(st.Src, "https", "http"); err != nil {
			v.errorf("stats.src", "%v", err)
		} else if u, _ := url.Parse(st.Src); strings.Contains(u.Host, "*") {
			v.errorf("stats.src", "host must not contain a wildcard") // the host becomes a CSP source
		}
		if st.WebsiteID == "" {
			v.errorf("stats.website_id", "required when stats.enabled")
		} else if !umamiIDRe.MatchString(st.WebsiteID) {
			v.errorf("stats.website_id", "must be a UUID (the Umami website id)")
		}
	}
	if t := c.Tunnel; t.Enabled && t.AuthToken == "" {
		v.errorf("tunnel.authtoken", "required when tunnel.enabled")
	}
}

func (v *validator) brand(c *Config) {
	b := &c.Brand
	if !langPattern.MatchString(b.DefaultLanguage) {
		v.errorf("brand.default_language", "must be a BCP 47 tag such as en or pt-BR")
	}
	if b.Pages.WaitingRoom.MusicURL != "" {
		if err := checkURL(b.Pages.WaitingRoom.MusicURL, "https", "http"); err != nil {
			v.errorf("brand.pages.waiting_room.music_url", "%v", err)
		}
	}
}

// placeholders refuses every Secret that still holds a template value.
func (v *validator) placeholders(c *Config) {
	walkSecrets(reflect.ValueOf(c).Elem(), "", func(p string, s Secret) {
		if s != "" && isPlaceholder(s.Reveal()) {
			v.errorf(p, "is a placeholder or default value; set a real secret")
		}
	})
}

// walkSecrets calls fn for every Secret reachable from v.
func walkSecrets(v reflect.Value, p string, fn func(string, Secret)) {
	switch v.Kind() { //nolint:exhaustive // only containers and secrets matter
	case reflect.String:
		if v.Type() == secretType {
			fn(p, Secret(v.String()))
		}
	case reflect.Struct:
		t := v.Type()
		for i := range t.NumField() {
			f := t.Field(i)
			if !f.IsExported() || yamlName(f) == "" {
				continue
			}
			walkSecrets(v.Field(i), joinPath(p, yamlName(f)), fn)
		}
	case reflect.Slice:
		for i := range v.Len() {
			walkSecrets(v.Index(i), fmt.Sprintf("%s[%d]", p, i), fn)
		}
	}
}

func isPlaceholder(s string) bool {
	l := strings.ToLower(s)
	for _, p := range placeholders {
		if strings.Contains(l, p) {
			return true
		}
	}
	return false
}

// bcryptHashRe is a bcrypt modular-crypt hash: $2a$/$2b$/$2y$, two-digit cost, 22-char salt + 31-char hash.
var bcryptHashRe = regexp.MustCompile(`^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{53}$`)

// checkBcryptHash accepts a well-formed bcrypt hash with a cost from 10 to 16.
// The error never contains the hash.
func checkBcryptHash(h string) error {
	m := bcryptHashRe.FindStringSubmatch(h)
	if m == nil {
		return fmt.Errorf("must be a bcrypt hash ($2a$, $2b$ or $2y$ followed by the cost and 53 characters); plain-text passwords are not accepted")
	}
	cost, _ := strconv.Atoi(m[1])
	if cost < minBcryptCost || cost > maxBcryptCost {
		return fmt.Errorf("bcrypt cost must be between %d and %d", minBcryptCost, maxBcryptCost)
	}
	return nil
}

func isBcrypt(s string) bool {
	return len(s) >= 59 && (strings.HasPrefix(s, "$2a$") || strings.HasPrefix(s, "$2b$") || strings.HasPrefix(s, "$2y$"))
}

// weakness returns why s is unfit as a shared secret, or "" when it is acceptable.
// It checks length, character diversity, Shannon entropy, adjacent-sequence density
// and an exactly repeated block; it never repeats the value.
//
// It is a heuristic, not an entropy estimate: it cannot tell random data from a
// memorable-but-guessable string. Weak secrets that are neither short, periodic,
// sequential nor symbol-poor pass (for example "Password123Password123Password12",
// a keyboard row, or a dictionary phrase). Operators are told to generate secrets
// with `openssl rand -hex 32`; the check only stops the obvious mistakes. Placeholders are reported once, by validator.placeholders,
// so weakness says nothing about them.
func weakness(s string, minBytes int) string {
	if isPlaceholder(s) {
		return ""
	}
	if len(s) < minBytes {
		return fmt.Sprintf("is %d bytes long, at least %d required", len(s), minBytes)
	}
	distinct := map[byte]int{}
	for i := range len(s) {
		distinct[s[i]]++
	}
	minDistinct, minEntropy := 6, 2.5
	if len(s) >= 48 {
		// Long enough to demand more than an 8-symbol alphabet (at most 3 bits/char). Below
		// 48 characters the bar stays lower: a random 32-character hex string would be
		// refused about once in 300 tries with 3.2.
		minDistinct, minEntropy = 8, 3.2
	} else if len(s) >= 32 {
		minDistinct, minEntropy = 10, 3.0
	}
	var h float64
	for _, n := range distinct {
		p := float64(n) / float64(len(s))
		h -= p * math.Log2(p)
	}
	if len(distinct) < minDistinct || h < minEntropy {
		return "has too little entropy (use random data)"
	}
	runs := 0
	for i := 1; i < len(s); i++ {
		if d := int(s[i]) - int(s[i-1]); d == 1 || d == -1 {
			runs++
		}
	}
	if runs*2 > len(s)-1 {
		return "is mostly sequential characters (use random data)"
	}
	for p := 1; p <= len(s)/2; p++ {
		if len(s)%p == 0 && strings.Repeat(s[:p], len(s)/p) == s {
			return "repeats a short pattern (use random data)"
		}
	}
	return ""
}

func (v *validator) intRange(p string, n, lo, hi int) {
	if n < lo || n > hi {
		v.errorf(p, "must be between %d and %d (got %d)", lo, hi, n)
	}
}

func (v *validator) positive(p string, d Duration) {
	if d <= 0 {
		v.errorf(p, "must be positive")
	}
}

func (v *validator) nonNegative(p string, d Duration) {
	if d < 0 {
		v.errorf(p, "must not be negative")
	}
}

// addrList validates a list of IPs and CIDRs.
func (v *validator) addrList(p string, list []string) {
	for i, e := range list {
		if _, err := parseIPOrCIDR(e); err != nil {
			v.errorf(fmt.Sprintf("%s[%d]", p, i), "%q is not an IP address or CIDR", e)
		}
	}
}

func parseIPOrCIDR(s string) (netip.Prefix, error) {
	if p, err := netip.ParsePrefix(s); err == nil {
		return p, nil
	}
	a, err := netip.ParseAddr(s)
	if err != nil {
		return netip.Prefix{}, fmt.Errorf("parse address: %w", err)
	}
	return netip.PrefixFrom(a, a.BitLen()), nil
}

// checkURL requires an absolute URL with one of the schemes, a host, no
// credentials and no fragment.
func checkURL(raw string, schemes ...string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return fmt.Errorf("must be an absolute %s URL", strings.Join(schemes, " or "))
	}
	if !contains(schemes, strings.ToLower(u.Scheme)) {
		return fmt.Errorf("scheme must be %s", strings.Join(schemes, " or "))
	}
	if u.User != nil {
		return fmt.Errorf("must not contain credentials")
	}
	if u.Fragment != "" {
		return fmt.Errorf("must not contain a fragment")
	}
	return nil
}

// checkOrigin accepts "*" or scheme://host[:port] without path, query or credentials.
func checkOrigin(o string) error {
	if o == "*" {
		return nil
	}
	if err := checkURL(o, "http", "https"); err != nil {
		return fmt.Errorf("must be an origin such as https://example.com (%w)", err)
	}
	u, _ := url.Parse(o)
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" {
		return fmt.Errorf("must be an origin without path or query")
	}
	return nil
}

// checkICEURL validates "stun:host[:port]" / "turn:host[:port][?transport=udp]".
func checkICEURL(raw string, schemes ...string) error {
	scheme, rest, ok := strings.Cut(raw, ":")
	if !ok || !contains(iceSchemeSet, scheme) || !contains(schemes, scheme) || rest == "" {
		return fmt.Errorf("must look like %s:host[:port]", strings.Join(schemes, ": or "))
	}
	hostPort, _, _ := strings.Cut(rest, "?")
	if strings.HasPrefix(hostPort, "//") || hostPort == "" {
		return fmt.Errorf("must look like %s:host[:port]", schemes[0])
	}
	host, port := hostPort, ""
	if strings.HasPrefix(hostPort, "[") || strings.Count(hostPort, ":") == 1 {
		h, p, err := net.SplitHostPort(hostPort)
		if err != nil {
			return fmt.Errorf("invalid host:port")
		}
		host, port = h, p
	}
	if host == "" {
		return fmt.Errorf("host is empty")
	}
	if port != "" {
		if _, err := parsePort(port); err != nil {
			return fmt.Errorf("invalid port")
		}
	}
	return nil
}

func isLoopbackListen(listen string) bool {
	host, _, err := net.SplitHostPort(listen)
	if err != nil || host == "" {
		return false
	}
	if host == "localhost" {
		return true
	}
	a, err := netip.ParseAddr(host)
	return err == nil && a.IsLoopback()
}

func contains(list []string, s string) bool { return slices.Contains(list, s) }

const (
	oidcListMax      = 64
	oidcListEntryMax = 256
)

var oidcClaimNameRe = regexp.MustCompile(`^[A-Za-z0-9_:./-]{1,64}$`)

// oidcLists validates required_groups, groups_claim and allowed_endpoint_hosts.
func (v *validator) oidcLists(o *OIDCConfig) {
	if len(o.RequiredGroups) > oidcListMax {
		v.errorf("auth.oidc.required_groups", "at most %d entries", oidcListMax)
	}
	seen := map[string]bool{}
	for i, g := range o.RequiredGroups {
		p := fmt.Sprintf("auth.oidc.required_groups[%d]", i)
		switch {
		case strings.TrimSpace(g) == "" || g != strings.TrimSpace(g):
			v.errorf(p, "must be non-empty and without surrounding blanks")
		case len(g) > oidcListEntryMax:
			v.errorf(p, "at most %d bytes", oidcListEntryMax)
		case seen[g]:
			v.errorf(p, "duplicate entry")
		}
		seen[g] = true
	}
	if o.GroupsClaim != "" && !oidcClaimNameRe.MatchString(o.GroupsClaim) {
		v.errorf("auth.oidc.groups_claim", "must be a claim name (letters, digits and _:./-, up to 64)")
	}
	if len(o.AllowedEndpointHosts) > oidcListMax {
		v.errorf("auth.oidc.allowed_endpoint_hosts", "at most %d entries", oidcListMax)
	}
	hosts := map[string]bool{}
	for i, h := range o.AllowedEndpointHosts {
		p := fmt.Sprintf("auth.oidc.allowed_endpoint_hosts[%d]", i)
		if !validBareHost(h) {
			v.errorf(p, "must be a bare host name (no scheme, path, port or credentials)")
			continue
		}
		if hosts[strings.ToLower(h)] {
			v.errorf(p, "duplicate entry")
		}
		hosts[strings.ToLower(h)] = true
	}
}

func validBareHost(h string) bool {
	if h == "" || len(h) > 253 || strings.ContainsAny(h, "/\\@:?#% *") {
		return false
	}
	for _, label := range strings.Split(h, ".") {
		if label == "" || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, c := range label {
			if (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') && (c < '0' || c > '9') && c != '-' {
				return false
			}
		}
	}
	return true
}

var (
	// umamiIDRe is the Umami website id: a UUID.
	umamiIDRe   = regexp.MustCompile(`^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$`)
	sentryEnvRe = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)
	sentryIDRe  = regexp.MustCompile(`^[0-9]+$`)
)

// checkSentryDSN checks the shape of a Sentry DSN (scheme://publickey[:secret]@host[/path]/projectid).
// The error text never contains any part of the value.
func checkSentryDSN(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User == nil || u.User.Username() == "" {
		return fmt.Errorf("must look like https://<key>@<host>/<project-id>")
	}
	if i := strings.LastIndex(u.Path, "/"); i < 0 || !sentryIDRe.MatchString(u.Path[i+1:]) {
		return fmt.Errorf("must end with the numeric project id")
	}
	return nil
}
