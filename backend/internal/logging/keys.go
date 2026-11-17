package logging

import "strings"

// Key vocabulary ([05] P1-T03, [01] 4.7). A key is sensitive when it contains
// one of these words, compared without case. The spec regex
// (?i)(pass(word)?|secret|token|api[_-]?key|authorization|cookie|credential|clavis|sdp)
// is widened with ticket (the R1 connect ticket), pwd, jwt, private key and the
// BYOK header family.
//
// "pass" is the spec's word too, and EVERY occurrence of it is sensitive
// (passcode, passkey, userpass, dbpass, SMTPPASS, pass1, ...), with one closed
// exception: a key whose tokens, after splitting it into words (snake_case,
// kebab-case, camelCase, digits), include one of benignPassWords has that token
// exempted, and only that token. So "bypass_lobby" and "passed" are not
// credentials, while "bypass_token" (token), "passed_password" (password) and
// "passThrough" (the token "pass") are.
var sensitiveWords = []string{
	"secret", "token", "authorization", "cookie", "credential",
	"clavis", "sdp", "ticket", "pwd", "jwt",
	"api_key", "api-key", "apikey", "private_key", "private-key", "privatekey",
	"x-aedes-byok", "x_aedes_byok", "byok_key", "byok-key", "byokkey",
}

// benignPassWords is the closed list of ordinary English words that contain
// "pass" and are never credentials when they stand as a whole word of a key.
var benignPassWords = []string{
	"passed", "passing", "passes", "passive", "compass",
	"bypass", "bypassed", "passthrough", "passenger", "passage",
}

// textTriggerWords are what makes a free-text string worth running the
// key=value scanner on: the sensitive words plus the standalone "pass".
var textTriggerWords = append([]string{"pass"}, sensitiveWords...)

var (
	sensitiveTable   = newFoldTable(sensitiveWords)
	textTriggerTable = newFoldTable(textTriggerWords)
)

// foldTable finds ASCII words in a string without case folding allocations:
// words are bucketed by their (lower-case) first byte.
type foldTable struct{ byFirst [256][]string }

func newFoldTable(words []string) *foldTable {
	t := &foldTable{}
	for _, w := range words {
		w = strings.ToLower(w)
		t.byFirst[w[0]] = append(t.byFirst[w[0]], w)
	}
	return t
}

// has reports whether s contains any word of the table, ignoring ASCII case.
func (t *foldTable) has(s string) bool {
	for i := 0; i < len(s); i++ {
		c := lower(s[i])
		for _, w := range t.byFirst[c] {
			if len(s)-i >= len(w) && strings.EqualFold(s[i:i+len(w)], w) {
				return true
			}
		}
	}
	return false
}

func lower(c byte) byte {
	if 'A' <= c && c <= 'Z' {
		return c + ('a' - 'A')
	}
	return c
}

func isLetter(c byte) bool { return ('a' <= c && c <= 'z') || ('A' <= c && c <= 'Z') }

// Character classes for splitting a key into words.
const (
	clsSep = iota
	clsLower
	clsUpper
	clsDigit
)

func charClass(c byte) int {
	switch {
	case 'a' <= c && c <= 'z', c >= 0x80:
		return clsLower
	case 'A' <= c && c <= 'Z':
		return clsUpper
	case '0' <= c && c <= '9':
		return clsDigit
	}
	return clsSep
}

// wordBreak reports whether a new word starts at key[i] (i >= 1): at any
// separator, at a digit/letter change, at lower->Upper (camelCase) and before
// the last capital of an acronym followed by lower case (SMTPPass -> SMTP, Pass).
func wordBreak(key string, i int) bool {
	p, c := charClass(key[i-1]), charClass(key[i])
	switch {
	case p == clsSep || c == clsSep:
		return true
	case p == clsDigit || c == clsDigit:
		return p != c
	case p == clsLower && c == clsUpper:
		return true
	case p == clsUpper && c == clsUpper:
		return i+1 < len(key) && charClass(key[i+1]) == clsLower
	}
	return false
}

func isBenignPassWord(word string) bool {
	for _, b := range benignPassWords {
		if strings.EqualFold(word, b) {
			return true
		}
	}
	return false
}

// hasPass reports whether "pass" occurs in key outside the benign whole-word
// tokens. It does not allocate.
func hasPass(key string) bool {
	if !containsFold(key, "pass") {
		return false
	}
	start := 0
	for i := 1; i <= len(key); i++ {
		if i < len(key) && !wordBreak(key, i) {
			continue
		}
		if w := key[start:i]; containsFold(w, "pass") && !isBenignPassWord(w) {
			return true
		}
		start = i
	}
	return false
}

// IsSensitiveKey reports whether a log key (attribute, map key, struct field)
// names a value that must be replaced by "[redacted]". Booleans and numbers
// under the keys of the exact-key allowlist (see keyAllowsScalar) are the one
// exception, decided by the caller who knows the value.
func IsSensitiveKey(key string) bool {
	return sensitiveTable.has(key) || hasPass(key)
}

// scalarKeyAllowlist are keys that contain a sensitive word but whose bool,
// numeric or duration value is not a secret and is wanted in the logs:
// AI usage accounting ([03] 3: usage.*, max_tokens, token budgets), the TURN
// credential lifetime (R16, turn.credential_ttl), the SDP media index fields of
// an ICE candidate and the token-expiry flag. Exact keys, compared without
// case and separators (max_tokens, maxTokens, MaxTokens). A string under any of
// them is still redacted.
var scalarKeyAllowlist = map[string]struct{}{
	"prompttokens": {}, "completiontokens": {}, "totaltokens": {},
	"maxtokens": {}, "maxcompletiontokens": {}, "maxoutputtokens": {}, "maxoutputtokensperhour": {},
	"inputtokens": {}, "outputtokens": {}, "tokensin": {}, "tokensout": {}, "tokensused": {},
	"credentialttl": {},
	"sdpmid":        {}, "sdpmlineindex": {},
	"tokenexpired": {},
}

// keyAllowsScalar reports whether a bool/number/duration under key may be
// logged although the key is sensitive.
func keyAllowsScalar(key string) bool {
	_, ok := scalarKeyAllowlist[normKey(key)]
	return ok
}

// normKey lower-cases key and drops the separators, so that room_id, roomId
// and Room-ID compare equal.
func normKey(key string) string {
	var b strings.Builder
	b.Grow(len(key))
	for i := 0; i < len(key); i++ {
		switch c := key[i]; c {
		case '_', '-', '.':
		default:
			b.WriteByte(lower(c))
		}
	}
	return b.String()
}

// isIPKey reports whether key is one of the standard IP attributes (remote_ip
// and its variants remoteIp, remote_addr, RemoteAddr, client_ip, ip).
func isIPKey(key string) bool {
	switch normKey(key) {
	case "remoteip", "clientip", "ip", "remoteaddr", "clientaddr":
		return true
	}
	return false
}

// isRoomKey reports whether key is the room id attribute (room_id, roomId).
func isRoomKey(key string) bool { return normKey(key) == "roomid" }

// isTicketMapKey reports the exact keys t and ct, the connect-ticket query
// parameters (R1): sensitive as keys of url.Values and request forms, while a
// one-letter attribute name is otherwise left alone.
func isTicketMapKey(key string) bool {
	return strings.EqualFold(key, "t") || strings.EqualFold(key, "ct")
}
