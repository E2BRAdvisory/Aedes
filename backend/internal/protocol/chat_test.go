package protocol

import (
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func t02Chat() ChatBody {
	return ChatBody{MsgID: t02Msg1, Text: "Ciao **a tutti**", Kind: ChatKindText}
}

// t02SealedRaw returns the JSON of a Sealed wrapper with a ciphertext of ctChars base64url characters.
func t02SealedRaw(t *testing.T, ctChars int) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(map[string]string{"enc": "A256GCM", "iv": sealedFixture(12, 1).IV, "ct": repeatStr("A", ctChars), "kid": "a1b2c3d4"})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestPayloadsChatBody(t *testing.T) {
	c := t02Chat()
	t02Check[ChatBody](t, []t02Case{
		{"valid", t02Mut(t, c), "", ""},
		{"valid private reply", t02Mut(t, c, "private", true, "replyTo", t02Peer2), "", ""},
		{"valid gif", t02Mut(t, c, "kind", "gif", "gifUrl", "https://media.giphy.com/media/x/giphy.gif"), "", ""},
		{"valid file_ref", t02Mut(t, c, "kind", "file_ref"), "", ""},
		{"valid ai", t02Mut(t, c, "kind", "ai"), "", ""},

		{"msgId invalid", t02Mut(t, c, "msgId", "m1"), "/payload/msgId", ""},
		{"msgId v4", t02Mut(t, c, "msgId", t02UUID4), "/payload/msgId", ""},
		{"msgId missing", t02Mut(t, c, "msgId", t02Del{}), "/payload/msgId", ""},
		{"text empty", t02Mut(t, c, "text", ""), "/payload/text", ""},
		{"text whitespace only", t02Mut(t, c, "text", " \n\t "), "/payload/text", ""},
		{"text 4000", t02Mut(t, c, "text", repeatStr("t", 4000)), "", ""},
		{"text 4001", t02Mut(t, c, "text", repeatStr("t", 4001)), "/payload/text", ""},
		{"text 4000 astral code points", t02Mut(t, c, "text", repeatStr("\U0001F600", 4000)), "", ""},
		{"text 4001 astral code points", t02Mut(t, c, "text", repeatStr("\U0001F600", 4001)), "/payload/text", ""},
		{"text multi-line", t02Mut(t, c, "text", "a\n\nb\tc"), "", ""},
		{"kind unknown", t02Mut(t, c, "kind", "sticker"), "/payload/kind", ""},
		{"kind missing", t02Mut(t, c, "kind", t02Del{}), "/payload/kind", ""},
		{"replyTo invalid", t02Mut(t, c, "replyTo", "x"), "/payload/replyTo", ""},

		{"gif without url", t02Mut(t, c, "kind", "gif"), "/payload/gifUrl", ""},
		{"gif with http url", t02Mut(t, c, "kind", "gif", "gifUrl", "http://media.giphy.com/a.gif"), "/payload/gifUrl", ""},
		{"gif with private ip", t02Mut(t, c, "kind", "gif", "gifUrl", "https://10.1.2.3/a.gif"), "/payload/gifUrl", ""},
		{"gif with localhost", t02Mut(t, c, "kind", "gif", "gifUrl", "https://localhost/a.gif"), "/payload/gifUrl", ""},
		{"gif with credentials", t02Mut(t, c, "kind", "gif", "gifUrl", "https://user:pw@media.giphy.com/a.gif"), "/payload/gifUrl", ""},
		{"gif with javascript url", t02Mut(t, c, "kind", "gif", "gifUrl", "javascript:alert(1)"), "/payload/gifUrl", ""},
		{"text message with gifUrl", t02Mut(t, c, "gifUrl", "https://media.giphy.com/a.gif"), "/payload/gifUrl", ""},
	})
}

func TestPayloadsChatBodyNormalises(t *testing.T) {
	c := ChatBody{MsgID: t02Msg1, Text: "  line1\nline\u202e2\u200b\t ", Kind: ChatKindText}
	if err := c.Validate(NewValidator()); err != nil {
		t.Fatal(err)
	}
	if c.Text != "line1\nline2" {
		t.Errorf("text = %q", c.Text)
	}
}

func TestPayloadsChatRelay(t *testing.T) {
	plain, _ := json.Marshal(t02Chat())
	r := ChatRelay{Body: plain, Recipients: []string{t02Peer2, t02Peer3}}
	sealed := t02SealedRaw(t, 40)
	t02Check[ChatRelay](t, []t02Case{
		{"valid plaintext", t02Mut(t, r), "", ""},
		{"valid plaintext without recipients", t02Mut(t, r, "recipients", t02Del{}), "", ""},
		{"valid sealed", t02Mut(t, r, "body", json.RawMessage(sealed)), "", ""},

		{"body missing", t02Mut(t, r, "body", t02Del{}), "/payload/body", ""},
		{"body is a string", t02Mut(t, r, "body", "hello"), "/payload/body", ""},
		{"body is an array", t02Mut(t, r, "body", []any{}), "/payload/body", ""},
		{"body null is refused as missing", t02Mut(t, r, "body", nil), "/payload/body", ""},
		{"plaintext text empty", t02Mut(t, r, "body.text", ""), "/payload/body/text", ""},
		{"plaintext text 4001", t02Mut(t, r, "body.text", repeatStr("t", 4001)), "/payload/body/text", ""},
		{"plaintext kind unknown", t02Mut(t, r, "body.kind", "x"), "/payload/body/kind", ""},
		{"plaintext msgId invalid", t02Mut(t, r, "body.msgId", "x"), "/payload/body/msgId", ""},
		{"plaintext field of the wrong type", t02Mut(t, r, "body.private", "yes"), "/payload/body", ""},

		{"sealed with a foreign cipher", t02Mut(t, r, "body.enc", "A128GCM"), "/payload/body", ""},
		{"sealed with a short iv", t02Mut(t, r, "body", map[string]string{"enc": "A256GCM", "iv": "AAAA", "ct": repeatStr("A", 40)}), "/payload/body", ""},
		{"sealed without ct", t02Mut(t, r, "body", map[string]string{"enc": "A256GCM", "iv": sealedFixture(12, 1).IV}), "/payload/body", ""},
		{"sealed with an extra field", t02Mut(t, r, "body", map[string]string{"enc": "A256GCM", "iv": sealedFixture(12, 1).IV, "ct": repeatStr("A", 40), "text": "leak"}), "/payload/body", ""},
		{"sealed with a bad kid", t02Mut(t, r, "body", map[string]string{"enc": "A256GCM", "iv": sealedFixture(12, 1).IV, "ct": repeatStr("A", 40), "kid": "xyz"}), "/payload/body", ""},

		{"recipients 64", t02Mut(t, r, "recipients", t02ids(64)), "", ""},
		{"recipients 65", t02Mut(t, r, "recipients", t02ids(65)), "/payload/recipients", ""},
		{"recipient invalid", t02Mut(t, r, "recipients", []string{t02Peer2, "x"}), "/payload/recipients/1", ""},
		{"recipient v4", t02Mut(t, r, "recipients", []string{t02UUID4}), "/payload/recipients/0", ""},
	})
}

// t02ids returns n distinct UUIDv7 strings.
func t02ids(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = fmt.Sprintf("01937a12-cc03-7f00-8abc-%012d", i)
	}
	return out
}

// TestPayloadsChatRelayCanonical: a plaintext body is replaced by the re-encoding of
// the validated struct (unknown keys dropped, text normalised), a sealed body is not touched.
func TestPayloadsChatRelayCanonical(t *testing.T) {
	r := ChatRelay{Body: json.RawMessage(`{"msgId":"` + t02Msg1 + `","text":" hi\u202e ","kind":"text","private":false,"extra":{"x":1}}`)}
	if err := r.Validate(NewValidator()); err != nil {
		t.Fatal(err)
	}
	want := `{"msgId":"` + t02Msg1 + `","text":"hi","kind":"text","private":false}`
	if string(r.Body) != want {
		t.Errorf("body = %s, want %s", r.Body, want)
	}

	sealed := t02SealedRaw(t, 40)
	s := ChatRelay{Body: append(json.RawMessage(" "), sealed...)}
	if err := s.Validate(NewValidator()); err != nil {
		t.Fatal(err)
	}
	if string(s.Body) != " "+string(sealed) {
		t.Errorf("sealed body was rewritten: %s", s.Body)
	}
}

// TestPayloadsChatRelaySize pins the 16 KiB limit of ChatRelay.Body, as transmitted.
func TestPayloadsChatRelaySize(t *testing.T) {
	n := 0
	for ; len(t02SealedRaw(t, n+4)) <= ChatRelayBodyMaxBytes; n += 4 {
	}
	at, over := t02SealedRaw(t, n), t02SealedRaw(t, n+4)
	if len(at) > ChatRelayBodyMaxBytes || len(over) <= ChatRelayBodyMaxBytes {
		t.Fatalf("setup: %d, %d", len(at), len(over))
	}
	if err := (&ChatRelay{Body: at}).Validate(NewValidator()); err != nil {
		t.Errorf("sealed body of %d bytes rejected: %v", len(at), err)
	}
	err := (&ChatRelay{Body: over}).Validate(NewValidator())
	var ce *CodedError
	if !errors.As(err, &ce) || ce.Code != CodeProtocolTooLarge || ce.Field != "/payload/body" {
		t.Errorf("sealed body of %d bytes: %v, want protocol.too_large at /payload/body", len(over), err)
	}
	// A plaintext body over the limit is rejected before it is parsed.
	big := `{"msgId":"` + t02Msg1 + `","text":"` + repeatStr("t", ChatRelayBodyMaxBytes) + `","kind":"text","private":false}`
	err = (&ChatRelay{Body: json.RawMessage(big)}).Validate(NewValidator())
	if !errors.As(err, &ce) || ce.Code != CodeProtocolTooLarge {
		t.Errorf("plaintext body over 16 KiB: %v", err)
	}
}

func TestPayloadsChatRoomEmoji(t *testing.T) {
	mk := func(emoji string) string { b, _ := json.Marshal(map[string]string{"emoji": emoji}); return string(b) }
	t02Check[ChatRoomEmoji](t, []t02Case{
		{"grinning face", mk("\U0001F600"), "", ""},
		{"party popper with shortcode", `{"emoji":"🎉","shortcodes":":tada:"}`, "", ""},
		{"skin tone modifier", mk("\U0001F44D\U0001F3FD"), "", ""},
		{"flag (regional indicators)", mk("\U0001F1EE\U0001F1F9"), "", ""},
		{"keycap", mk("1️⃣"), "", ""},
		{"heart with variation selector", mk("❤️"), "", ""},
		{"zwj family (the joiners are stripped by 2.7)", mk("\U0001F468\u200d\U0001F469\u200d\U0001F467"), "", ""},
		{"emoji next to text", mk("ok \U0001F600"), "", ""},
		{"16 code points", mk(repeatStr("\U0001F600", 16)), "", ""},

		{"17 code points", mk(repeatStr("\U0001F600", 17)), "/payload/emoji", ""},
		{"empty", mk(""), "/payload/emoji", ""},
		{"missing", `{}`, "/payload/emoji", ""},
		{"letters only", mk("a"), "/payload/emoji", ""},
		{"digits only", mk("123"), "/payload/emoji", ""},
		{"copyright sign is Emoji=Yes", mk("\u00a9"), "", ""},
		{"fully qualified copyright", mk("\u00a9\ufe0f"), "", ""},
		{"fully qualified double exclamation", mk("\u203c\ufe0f"), "", ""},
		{"fully qualified information source", mk("\u2139\ufe0f"), "", ""},
		{"trade mark and left-right arrow with selector", mk("\u2122\ufe0f\u2194\ufe0f"), "", ""},
		{"circled M", mk("\u24c2"), "", ""},
		{"any code point before U+FE0F is a presentation sequence", mk("a\ufe0f"), "", ""},
		{"a variation selector alone is not an emoji", mk("\ufe0f"), "/payload/emoji", ""},
		{"arrow outside the table", mk("\u2190"), "/payload/emoji", ""},
		{"registered-sign lookalike text", mk("(c)"), "/payload/emoji", ""},
		{"punctuation", mk("!?"), "/payload/emoji", ""},
		{"only a bidi override", mk("\u202e"), "/payload/emoji", ""},
		{"only whitespace", mk("   "), "/payload/emoji", ""},
		{"markup", mk("<b>"), "/payload/emoji", ""},
		{"shortcodes 64", `{"emoji":"🎉","shortcodes":"` + repeatStr("s", 64) + `"}`, "", ""},
		{"shortcodes 65", `{"emoji":"🎉","shortcodes":"` + repeatStr("s", 65) + `"}`, "/payload/shortcodes", ""},
	})
	e := ChatRoomEmoji{Emoji: "\U0001F468\u200d\U0001F469"}
	if err := e.Validate(NewValidator()); err != nil || e.Emoji != "\U0001F468\U0001F469" {
		t.Errorf("zwj handling: %q %v", e.Emoji, err)
	}
}

// TestPayloadsChatRelayCanonicalIdempotent: the canonical form of a plaintext body
// is not HTML-escaped, so it never outgrows the field limit, and validating it again
// gives the same bytes (it used to grow six-fold for "<", ">" and "&").
func TestPayloadsChatRelayCanonicalIdempotent(t *testing.T) {
	head := `{"msgId":"` + t02Msg1 + `","text":"`
	tail := `","kind":"text","private":false}`
	for _, tc := range []struct {
		name, text string
		wantText   string
	}{
		{"4000 less-than signs", repeatStr("<", 4000), repeatStr("<", 4000)},
		{"4000 greater-than signs", repeatStr(">", 4000), repeatStr(">", 4000)},
		{"4000 ampersands", repeatStr("&", 4000), repeatStr("&", 4000)},
		{"mixed markup", repeatStr("<a href=\\\"x\\\">&</a>", 200), repeatStr("<a href=\"x\">&</a>", 200)},
		{"U+2028 is stripped by the text pipeline", "a" + repeatStr(" ", 3000) + "b", "ab"},
		{"escaped input shrinks", repeatStr(t02UEsc+"003c", 2000), repeatStr("<", 2000)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := ChatRelay{Body: json.RawMessage(head + tc.text + tail)}
			if err := r.Validate(NewValidator()); err != nil {
				t.Fatal(err)
			}
			if len(r.Body) > ChatRelayBodyMaxBytes {
				t.Fatalf("canonical body is %d bytes, over the %d limit", len(r.Body), ChatRelayBodyMaxBytes)
			}
			var b ChatBody
			if err := json.Unmarshal(r.Body, &b); err != nil || b.Text != tc.wantText {
				t.Fatalf("canonical text = %.40q, err=%v", b.Text, err)
			}
			if strings.ContainsAny(string(r.Body), "\n") || strings.Contains(string(r.Body), t02UEsc+"003c") || strings.Contains(string(r.Body), t02UEsc+"0026") {
				t.Errorf("canonical body is HTML-escaped or has a newline: %.80s", r.Body)
			}
			again := ChatRelay{Body: append(json.RawMessage(nil), r.Body...)}
			if err := again.Validate(NewValidator()); err != nil {
				t.Fatalf("canonical body rejected on the second pass: %v", err)
			}
			if string(again.Body) != string(r.Body) {
				t.Errorf("not idempotent:\n%.80s\n%.80s", r.Body, again.Body)
			}
		})
	}
	c := CaptionRelay{Body: json.RawMessage(`{"text":"` + repeatStr("<", 1000) + `","final":true,"at":1}`)}
	if err := c.Validate(NewValidator()); err != nil || len(c.Body) > CaptionRelayBodyMaxBytes || strings.Contains(string(c.Body), t02UEsc+"003c") {
		t.Errorf("caption canonical body: len=%d err=%v", len(c.Body), err)
	}
}

// TestPayloadsChatEmojiRanges pins the exported table the TypeScript validator is generated from.
func TestPayloadsChatEmojiRanges(t *testing.T) {
	want := [][2]rune{
		{0x00A9, 0x00A9}, {0x00AE, 0x00AE}, {0x203C, 0x203C}, {0x2049, 0x2049}, {0x20E3, 0x20E3}, {0x2122, 0x2122}, {0x2139, 0x2139},
		{0x2194, 0x2199}, {0x21A9, 0x21AA}, {0x231A, 0x231B}, {0x23E9, 0x23F3}, {0x23F8, 0x23FA}, {0x24C2, 0x24C2},
		{0x25AA, 0x25AB}, {0x25B6, 0x25B6}, {0x25C0, 0x25C0}, {0x25FB, 0x25FE}, {0x2600, 0x27BF},
		{0x2934, 0x2935}, {0x2B05, 0x2B07}, {0x2B1B, 0x2B1C}, {0x2B50, 0x2B50}, {0x2B55, 0x2B55},
		{0x3030, 0x3030}, {0x303D, 0x303D}, {0x3297, 0x3297}, {0x3299, 0x3299}, {0x1F000, 0x1FAFF},
	}
	if !reflect.DeepEqual(EmojiRanges, want) {
		t.Errorf("EmojiRanges changed: update the TypeScript generator and this test together\n got %x\nwant %x", EmojiRanges, want)
	}
	for i, r := range EmojiRanges {
		if r[0] > r[1] || (i > 0 && r[0] <= EmojiRanges[i-1][1]) {
			t.Errorf("range %d %x is not ascending and disjoint", i, r)
		}
	}
	if EmojiPresentationSelector != 0xFE0F {
		t.Error("EmojiPresentationSelector must be U+FE0F")
	}
	// Every Emoji=Yes code point named by the review is accepted bare.
	for _, r := range []rune{0xA9, 0xAE, 0x203C, 0x2049, 0x2122, 0x2139, 0x2194, 0x2199, 0x21A9, 0x21AA, 0x24C2, 0x25AA, 0x25AB, 0x25B6, 0x25C0, 0x25FB, 0x25FE} {
		if !containsEmoji(string(r)) {
			t.Errorf("U+%04X not accepted", r)
		}
	}
}
