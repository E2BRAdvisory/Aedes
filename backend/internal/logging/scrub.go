package logging

import (
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Redacted is the replacement for the value of a sensitive key and for
// scrubbed fragments of a string.
const Redacted = "[redacted]"

// maxScrubLen is the longest string ScrubString processes whole; beyond it
// (plus truncSlack, which keeps the function idempotent on its own output) the
// rest is dropped and replaced by a truncation marker. A log line is not a
// transport for megabytes, and the scrub must stay cheap.
const (
	maxScrubLen = 16 << 10
	truncSlack  = 64
	truncPrefix = "…[truncated "
	// tailWindow is how far back from the cut ScrubString looks for the start
	// of the token that the cut may have split.
	tailWindow = 4 << 10
	// maxExpansion bounds how much longer than maxScrubLen the already scrubbed,
	// truncated output of a previous call can be (replacements are longer than
	// the values they replace): such a string is not cut a second time.
	maxExpansion = 8
)

// Value scrubbing: patterns applied, in this order, to every string that
// reaches a handler (messages, string attributes, error texts, nested values).
// Each pattern is linear-time (Go RE2), and none runs unless the byte scan in
// scanTriggers saw a marker that can make it match, so the common innocuous
// string costs one pass and no allocation.
var (
	// -----BEGIN ... PRIVATE KEY----- blocks, also when truncated.
	pemRE = regexp.MustCompile(`(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)`)

	// scheme://user:pass@host and scheme://token@host. The userinfo ends at the
	// last '@' before the first '/', '?' or '#' so an unescaped '@' in a password
	// does not leak its tail.
	urlUserinfoRE = regexp.MustCompile(`([A-Za-z][A-Za-z0-9+.\-]*://)[^\s/?#@:]+(?::[^\s/?#]*)?@`)

	// `ticket "abc"`, `token 'abc'`: a sensitive word followed by a quoted value
	// (the %q form of an error message).
	quotedWordRE = regexp.MustCompile(`(?i)\b((?:ticket|token|secret|passw\w*|api[_-]?key)\s+)("[^"]*"|'[^']*')`)

	// Bearer <token> (RFC 6750 b64token alphabet, plus % for encoded forms).
	bearerRE = regexp.MustCompile(`(?i)\bbearer\s+(?:bearer\s+)*[A-Za-z0-9\-._~+/%]+=*`)

	// Connect-ticket query parameter of /ws URLs (R1): t=... and ct=..., at the
	// start of the string, after a query delimiter, whitespace or a bracket
	// ([01] 4.7 writes the replacement as t=REDACTED).
	ticketRE = regexp.MustCompile(`(?i)((?:^|[\s\v?&;,("'\[{])c?t=)[^&\s"'#),;\]}]+`)

	// The %v rendering of url.Values / a request form: map[ct:[x y] t:[z]].
	ticketListRE = regexp.MustCompile(`(?i)((?:^|[\s\v?&;,("'\[{])c?t:\[)[^\]]*`)

	// Compact JWS (header.payload.signature), always starting with {" in base64url.
	jwtRE = regexp.MustCompile(`\beyJ[A-Za-z0-9_\-]{4,}\.[A-Za-z0-9_\-]{4,}\.[A-Za-z0-9_\-]*`)

	// ICE candidates carry private and public addresses ([01] 4.7).
	candidateRE = regexp.MustCompile(`(?i)\bcandidate:(?:\[redacted\]|\S+(?:[ \t]+\S+)*)`)

	// An SDP body: the version line followed by another line, with real or
	// escaped (%q, JSON) line breaks.
	sdpBodyRE = regexp.MustCompile(`v=0(?:\r?\n|\\r\\n|\\n)[a-z]=`)

	// SDP lines that carry credentials or addresses, redacted wherever they
	// appear, also in a fragment without the version line: ice-pwd, ice-ufrag,
	// fingerprint, candidate, connection and origin addresses.
	sdpLineRE = regexp.MustCompile(`(a=(?:ice-pwd|ice-ufrag|fingerprint|candidate):|c=IN IP[46] |o=\S+ \d+ \d+ IN IP[46] )[^\r\n"\\]*`)
)

// trigger flags: which rules may match a given string.
const (
	tPEM uint16 = 1 << iota
	tURL
	tKV
	tQuotedWord
	tBearer
	tTicket
	tJWT
	tCandidate
	tSDP
)

// scanTriggers reads s once (plus a few substring searches) and reports the
// rules that can possibly match. It never allocates. A false positive only
// costs a regex run; a false negative would be a leak, so every marker below is
// a necessary condition of its rule.
func scanTriggers(s string) uint16 {
	var f uint16
	var hasAt, hasColon, hasEq, hasQuote bool
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '@':
			hasAt = true
		case ':':
			hasColon = true
			if i+1 < len(s) && s[i+1] == '[' && tickets(s, i) {
				f |= tTicket
			}
		case '"', '\'':
			hasQuote = true
		case '=':
			hasEq = true
			if tickets(s, i) {
				f |= tTicket
			}
		}
	}
	if hasAt && strings.Contains(s, "://") {
		f |= tURL
	}
	if (hasColon || hasEq) && textTriggerTable.has(s) {
		f |= tKV
	}
	if hasQuote && textTriggerTable.has(s) {
		f |= tQuotedWord
	}
	if containsFold(s, "bearer") {
		f |= tBearer
	}
	if strings.Contains(s, "eyJ") {
		f |= tJWT
	}
	if strings.Contains(s, "-----BEGIN") {
		f |= tPEM
	}
	if hasColon && containsFold(s, "candidate:") {
		f |= tCandidate
	}
	if hasEq && (strings.Contains(s, "v=0") || strings.Contains(s, "a=") || strings.Contains(s, "c=IN IP") || strings.Contains(s, "o=")) {
		f |= tSDP
	}
	return f
}

// tickets reports whether the separator at s[i] follows a t or ct that starts
// the string or follows a delimiter: the shapes ticketRE and ticketListRE match.
func tickets(s string, i int) bool {
	if i < 1 || lower(s[i-1]) != 't' {
		return false
	}
	j := i - 1
	if j >= 1 && lower(s[j-1]) == 'c' {
		j--
	}
	return j == 0 || isTicketDelim(s[j-1])
}

func isTicketDelim(c byte) bool {
	switch c {
	case ' ', '\t', '\r', '\n', '\v', '\f', '?', '&', ';', ',', '(', '"', '\'', '[', '{':
		return true
	}
	return false
}

// containsFold reports whether s contains sub (lower-case ASCII), ignoring case.
func containsFold(s, sub string) bool {
	n := len(sub)
	for i := 0; i+n <= len(s); i++ {
		if lower(s[i]) == sub[0] && strings.EqualFold(s[i:i+n], sub) {
			return true
		}
	}
	return false
}

// ScrubString removes credentials embedded in free text: private key blocks,
// userinfo of URLs, Authorization/Cookie/BYOK header values, key=value pairs
// whose key is sensitive (IsSensitiveKey), quoted values after a sensitive
// word, Bearer tokens, the t=/ct= connect-ticket parameters, JWTs, ICE
// candidates, SDP credential and address lines and whole SDP bodies. A string
// with nothing to scrub is returned as is, without allocating. Strings longer
// than 16 KiB are cut there and end with a truncation marker. Within the limit
// the function is idempotent.
func ScrubString(s string) string {
	if s == "" {
		return s
	}
	cut := 0
	if len(s) > maxScrubLen+truncSlack && !alreadyTruncated(s) {
		n := maxScrubLen
		for n > 0 && !utf8.RuneStart(s[n]) {
			n--
		}
		cut = len(s) - n
		s = cutAt(s, n)
	}
	if f := scanTriggers(s); f != 0 {
		s = scrubTriggered(s, f)
	}
	if cut > 0 {
		s += " " + truncPrefix + strconv.Itoa(cut) + " bytes]" // the blank keeps the marker out of any token
	}
	return s
}

// alreadyTruncated reports whether s is the (scrubbed, hence possibly longer)
// output of an earlier ScrubString call that hit the limit: it ends with the
// truncation marker and is no longer than a scrubbed 16 KiB can get. Such a
// string is not cut again, which keeps ScrubString idempotent.
func alreadyTruncated(s string) bool {
	return len(s) <= maxExpansion*maxScrubLen && strings.HasSuffix(s, " bytes]") &&
		strings.Contains(s[max(0, len(s)-48):], truncPrefix)
}

// cutAt returns s[:n], except that a token the cut may have split is replaced
// by the redaction marker: the part of s[:n] after the last separator (white
// space or a quote, looked for within tailWindow bytes) goes entirely when it
// holds a URL authority, a JWT start or a sensitive word, because the rest of
// the secret (the "@" that makes userinfo recognisable, the JWT signature, the
// value after "password=") is on the other side of the cut.
func cutAt(s string, n int) string {
	lo := max(0, n-tailWindow)
	start := lo
	for i := n - 1; i >= lo; i-- {
		if c := s[i]; c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '"' || c == '\'' {
			start = i + 1
			break
		}
	}
	tail := s[start:n]
	if tail != "" && (strings.Contains(tail, "://") || strings.Contains(tail, "eyJ") ||
		strings.Contains(tail, "-----BEGIN") || textTriggerTable.has(tail) || containsFold(tail, "bearer")) {
		return s[:start] + Redacted
	}
	return s[:n]
}

func scrubTriggered(s string, f uint16) string {
	if f&tSDP != 0 {
		if sdpBodyRE.MatchString(s) {
			return "[redacted-sdp]"
		}
		s = sdpLineRE.ReplaceAllString(s, "${1}"+Redacted)
	}
	if f&tPEM != 0 {
		s = pemRE.ReplaceAllString(s, Redacted)
	}
	if f&tURL != 0 {
		s = urlUserinfoRE.ReplaceAllString(s, "${1}"+Redacted+"@")
	}
	if f&tKV != 0 {
		s = scrubKV(s)
	}
	if f&tQuotedWord != 0 {
		s = quotedWordRE.ReplaceAllString(s, "${1}"+Redacted)
	}
	if f&tBearer != 0 {
		s = bearerRE.ReplaceAllString(s, "Bearer "+Redacted)
	}
	if f&tTicket != 0 {
		s = ticketRE.ReplaceAllString(s, "${1}REDACTED")
		s = ticketListRE.ReplaceAllString(s, "${1}REDACTED")
	}
	if f&tJWT != 0 {
		s = jwtRE.ReplaceAllString(s, Redacted)
	}
	if f&tCandidate != 0 {
		s = candidateRE.ReplaceAllString(s, "candidate:"+Redacted)
	}
	return s
}

func isKeyChar(c byte) bool {
	return isLetter(c) || ('0' <= c && c <= '9') || c == '_' || c == '.' || c == '-'
}

// isLineKey reports the header-like keys whose value runs to the end of the
// line ("Cookie: a=1; b=2", "Authorization: Basic abc=="): authorization,
// proxy-authorization, cookie, set-cookie and the X-Aedes-BYOK-* headers.
func isLineKey(key string) bool {
	for _, k := range [...]string{"authorization", "proxy-authorization", "cookie", "set-cookie"} {
		if strings.EqualFold(key, k) {
			return true
		}
	}
	const byok = "x-aedes-byok-"
	return len(key) >= len(byok) && strings.EqualFold(key[:len(byok)], byok)
}

// scrubKV replaces the value of every "key=value", "key: value" and
// `"key":"value"` pair (also with escaped quotes, `{\"key\":\"value\"}`) whose
// key is sensitive according to IsSensitiveKey, so that free text and
// attribute keys share one vocabulary. Quoted values end at the matching
// quote, header-like keys take the rest of the line, other values end at white
// space or one of , ; & " ' } ]. Values already redacted are left alone.
func scrubKV(s string) string {
	var b strings.Builder
	last := 0
	for i := 0; i < len(s); {
		if c := s[i]; c != '=' && c != ':' {
			i++
			continue
		}
		// The key: optional blanks, an optional closing quote (plain or
		// backslash-escaped), then [A-Za-z0-9_.-]+.
		ke := i
		for ke > 0 && (s[ke-1] == ' ' || s[ke-1] == '\t') {
			ke--
		}
		if ke > 0 && (s[ke-1] == '"' || s[ke-1] == '\'') {
			ke--
			if ke > 0 && s[ke-1] == '\\' {
				ke--
			}
		}
		ks := ke
		for ks > 0 && isKeyChar(s[ks-1]) {
			ks--
		}
		vs := i + 1
		for vs < len(s) && (s[vs] == ' ' || s[vs] == '\t') {
			vs++
		}
		key := s[ks:ke]
		if key == "" || !IsSensitiveKey(key) {
			i++
			continue
		}
		ve := valueEnd(s, vs, isLineKey(key))
		if ve > vs && !strings.HasPrefix(s[vs:ve], Redacted) {
			b.WriteString(s[last:vs])
			b.WriteString(Redacted)
			last = ve
		}
		i = max(ve, i+1)
	}
	if last == 0 {
		return s
	}
	b.WriteString(s[last:])
	return b.String()
}

// valueEnd returns the end of the value starting at vs (vs when it is empty).
func valueEnd(s string, vs int, line bool) int {
	if vs >= len(s) {
		return vs
	}
	if strings.HasPrefix(s[vs:], Redacted) {
		return vs + len(Redacted)
	}
	if strings.HasPrefix(s[vs:], truncPrefix) {
		return vs // a key left dangling by the truncation has no value
	}
	switch c := s[vs]; {
	case c == '"' || c == '\'':
		for j := vs + 1; j < len(s); j++ {
			if s[j] == '\\' {
				j++
				continue
			}
			if s[j] == c {
				return j + 1
			}
		}
		return len(s)
	case c == '\\' && vs+1 < len(s) && (s[vs+1] == '"' || s[vs+1] == '\''):
		closer := s[vs : vs+2]
		if k := strings.Index(s[vs+2:], closer); k >= 0 {
			return vs + 2 + k + 2
		}
		return len(s)
	}
	if line {
		if k := strings.IndexAny(s[vs:], "\r\n"); k >= 0 {
			return vs + k
		}
		return len(s)
	}
	j := vs
	// "Bearer <token>" counts as one value.
	if len(s)-j > 7 && strings.EqualFold(s[j:j+6], "bearer") && (s[j+6] == ' ' || s[j+6] == '\t') {
		j += 7
		for j < len(s) && (s[j] == ' ' || s[j] == '\t') {
			j++
		}
	}
	for j < len(s) && !isValueStop(s[j]) {
		j++
	}
	return j
}

func isValueStop(c byte) bool {
	switch c {
	case ' ', '\t', '\r', '\n', ',', ';', '&', '"', '\'', '}', ']':
		return true
	}
	return false
}
