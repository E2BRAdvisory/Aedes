package protocol

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"regexp"
	"strings"
	"testing"
)

// Tests of the integration of the payload files of P2-T02 and P2-T03: one helper
// for Sealable fields, one constant per quantity, one rule per content, whichever
// transport carries it.

// repeatStr is strings.Repeat, the one helper of the tests of every payload file for a long string.
func repeatStr(s string, n int) string { return strings.Repeat(s, n) }

// unifiedDecls returns the names of the package-level declarations (types,
// constants, variables and functions) of the non-test source of the package,
// exported or not.
func unifiedDecls(t *testing.T) map[string]bool {
	t.Helper()
	pkgs, err := parser.ParseDir(token.NewFileSet(), ".", func(fi os.FileInfo) bool { return !strings.HasSuffix(fi.Name(), "_test.go") }, 0)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]bool{}
	for _, p := range pkgs {
		for _, f := range p.Files {
			for _, d := range f.Decls {
				switch d := d.(type) {
				case *ast.FuncDecl:
					if d.Recv == nil {
						out[d.Name.Name] = true
					}
				case *ast.GenDecl:
					for _, sp := range d.Specs {
						switch sp := sp.(type) {
						case *ast.TypeSpec:
							out[sp.Name.Name] = true
						case *ast.ValueSpec:
							for _, n := range sp.Names {
								out[n.Name] = true
							}
						}
					}
				}
			}
		}
	}
	return out
}

// TestUnifiedSymbolsStayRemoved fails when a duplicate that the integration removed
// is declared again: each quantity has one constant, each helper one implementation.
func TestUnifiedSymbolsStayRemoved(t *testing.T) {
	decls := unifiedDecls(t)
	for _, name := range []string{
		// helpers of P2-T02 and P2-T03 for Sealable fields, control characters, integers
		"openSealableField", "repoint", "marshalCanonical", "payloadValidator",
		// constants and types that stated one quantity twice
		"WbMaxObjectBytes", "BreakoutMaxRooms", "BreakoutMaxIndex", "DCChatTextMaxLen", "DCSpeechTextMaxLen",
		"TranslateLangCodeMaxLen", "EmojiMaxLen", "DCReactionMaxLen", "ICESdpMidMaxLen",
		"DCChatKind", "DCChatText", "DCChatGif", "DCChatFileRef", "DCChatAI",
	} {
		if decls[name] {
			t.Errorf("%s is declared again: use the single definition", name)
		}
	}
	for _, name := range []string{"sealableBody", "isControl", "hasControl", "maxSafeInteger", "marshalPlain", "BCP47TagMaxLen", "ChatTextMaxLen", "ChatEmojiMaxLen", "SpeechTextMaxLen", "WbObjectMaxBytes", "BreakoutRoomsMax", "MidMaxLen"} {
		if !decls[name] {
			t.Errorf("%s, the single definition, is missing", name)
		}
	}
}

// TestUnifiedLimitNames enforces the naming scheme <Scope><Thing>Max<Unit> for every
// exported constant that states a bound: Max or Min comes after at least one word
// and is followed by nothing or by one unit: Len (a length in the unit that the
// comment states, code points for text), Bytes, Chars (base64 characters), Ms, Sec,
// Minutes, Meters, or Default. "Min" as the last word would be ambiguous next to
// the Min of a lower bound, so minutes are spelled out.
func TestUnifiedLimitNames(t *testing.T) {
	pkgs, err := parser.ParseDir(token.NewFileSet(), ".", func(fi os.FileInfo) bool { return !strings.HasSuffix(fi.Name(), "_test.go") }, 0)
	if err != nil {
		t.Fatal(err)
	}
	token := regexp.MustCompile(`(Max|Min)([A-Z]|$)`)
	scheme := regexp.MustCompile(`^[A-Za-z0-9]*[a-z0-9A-Z](Max|Min)(Default|Len|Bytes|Chars|Ms|Sec|Minutes|Meters)?$`)
	// A unit before Max or Min (DurationSecMax) or Min as the unit of minutes (DurationMaxMin).
	misordered := regexp.MustCompile(`(Sec|Ms|Bytes|Len|Chars|Meters|Minutes)(Max|Min)$|MaxMin$`)
	unit := regexp.MustCompile(`(Bytes|Len|Chars|Ms|Sec|Meters|Threshold)$`)
	// Sizes, timeouts and framing constants that are not bounds.
	notALimit := map[string]bool{
		"BreakoutSuffixLen": true, "DCFileBlobCompactBytes": true, "DCFileBufferedLowThreshold": true, "DCFileDefaultFrameBytes": true,
		"DCFileFrameHeaderBytes": true, "DCFileHighWaterBytes": true, "DCFileLegacyFrameBytes": true, "DCFileOfferTimeoutSec": true,
		"DCFilePartialDiscardSec": true, "DCFileProgressEveryBytes": true, "DCFileStallTimeoutSec": true, "DCFileTransferIDBytes": true,
		"DCFragTimeoutSec": true, "DCSHA256HexLen": true, "SealedIVBytes": true, "SealedKIDLen": true, "SealedTagBytes": true,
	}
	for _, bad := range []string{"AnnotateShapeMaxTokens", "DurationSecMax", "BreakoutDurationMaxMin", "MaxTextCodePoints", "WbTextMaxCodePoints", "MaxJSONDepth"} {
		if token.MatchString(bad) && scheme.MatchString(bad) && !misordered.MatchString(bad) {
			t.Errorf("the scheme accepts %s", bad)
		}
	}
	checked := 0
	for _, p := range pkgs {
		for _, f := range p.Files {
			for _, d := range f.Decls {
				gd, ok := d.(*ast.GenDecl)
				if !ok || gd.Tok.String() != "const" {
					continue
				}
				for _, sp := range gd.Specs {
					for _, n := range sp.(*ast.ValueSpec).Names {
						if n.IsExported() && !token.MatchString(n.Name) && unit.MatchString(n.Name) && !notALimit[n.Name] {
							t.Errorf("%s has a unit but no Max or Min: a limit is named <Scope><Thing>Max<Unit> (add it to notALimit if it is a size, a timeout or a framing constant)", n.Name)
						}
						if !n.IsExported() || !token.MatchString(n.Name) {
							continue
						}
						checked++
						if !scheme.MatchString(n.Name) || misordered.MatchString(n.Name) {
							t.Errorf("%s does not follow <Scope><Thing>Max<Unit>", n.Name)
						}
					}
				}
			}
		}
	}
	if checked < 80 {
		t.Errorf("only %d limit constants checked", checked)
	}
}

// TestUnifiedLimitsAreOneQuantity pins the constants that were duplicated: the
// DataChannel message and the relay body share the text, emoji, speech and language
// limits, and the breakout, poll and mid limits have one source.
func TestUnifiedLimitsAreOneQuantity(t *testing.T) {
	for name, c := range map[string][2]int64{
		"BCP47TagMaxLen":   {BCP47TagMaxLen, 35},
		"MidMaxLen":        {MidMaxLen, 32},
		"EnvelopeMaxBytes": {EnvelopeMaxBytes, 1<<20 + 16<<10},
	} {
		if c[0] != c[1] {
			t.Errorf("%s = %d, want %d", name, c[0], c[1])
		}
	}
	l := DefaultLimits()
	if l.PollMaxPerRoom != PollsPerRoomMax || l.PollMaxOptions != PollOptionsMax || l.BreakoutMaxRooms != BreakoutRoomsMax ||
		l.MaxWbObjectBytes != WbObjectMaxBytes || l.ChatMaxChars != ChatTextMaxLen {
		t.Errorf("DefaultLimits does not state the limits through their constants: %+v", l)
	}
	// The generated BreakoutIDPattern spells the maximum room number in its regular expression.
	re := mustCompilePattern(t, BreakoutIDPattern)
	for n := 1; n <= BreakoutRoomsMax+1; n++ {
		id := fmt.Sprintf("room~b%d-0123456789ab", n)
		if got := re.MatchString(id); got != (n <= BreakoutRoomsMax) {
			t.Errorf("%s: pattern match %v with BreakoutRoomsMax=%d", id, got, BreakoutRoomsMax)
		}
		if got := IsBreakoutID(id); got != (n <= BreakoutRoomsMax) {
			t.Errorf("%s: IsBreakoutID %v with BreakoutRoomsMax=%d", id, got, BreakoutRoomsMax)
		}
	}
}

// unifiedOutcome is where a validator failed: the code and the JSON pointer, or "" when it accepted.
func unifiedOutcome(err error) string {
	if err == nil {
		return ""
	}
	b := BodyOf(err)
	return string(b.Code) + " " + b.Field
}

// TestUnifiedDataChannelAndRelayAgree runs the same content through the relay body
// (ChatBody, SpeechBody) and the DataChannel message (DCChatMsg, DCSpeech): 02
// section 7.2.1 gives the same rules for the same text, so the outcome and the
// field must be identical.
func TestUnifiedDataChannelAndRelayAgree(t *testing.T) {
	id := t03ID(1)
	long := func(n int) string { return strings.Repeat("a", n) }
	chat := []struct {
		name, kind, text, gif, reply string
		wantOK                       bool
	}{
		{"text", "text", "ciao", "", "", true},
		{"multi-line text", "text", "a\nb\tc", "", "", true},
		{"text 4000", "text", long(ChatTextMaxLen), "", "", true},
		{"text 4001", "text", long(ChatTextMaxLen + 1), "", "", false},
		{"empty text", "text", " \u200b ", "", "", false},
		{"gif with url", "gif", "wow", "https://media.example.com/a.gif", "", true},
		{"gif without url", "gif", "wow", "", "", false},
		{"url on text", "text", "wow", "https://media.example.com/a.gif", "", false},
		{"url on file_ref", "file_ref", "wow", "https://media.example.com/a.gif", "", false},
		{"gif url http", "gif", "wow", "http://media.example.com/a.gif", "", false},
		{"gif url localhost", "gif", "wow", "https://localhost/a.gif", "", false},
		{"gif url private ip", "gif", "wow", "https://10.0.0.1/a.gif", "", false},
		{"file_ref", "file_ref", "a.txt", "", "", true},
		{"ai", "ai", "answer", "", "", true},
		{"unknown kind", "x", "hi", "", "", false},
		{"reply", "text", "hi", "", t03ID(2), true},
		{"bad reply", "text", "hi", "", "r1", false},
	}
	for _, c := range chat {
		t.Run("chat "+c.name, func(t *testing.T) {
			body := ChatBody{MsgID: id, Text: c.text, Kind: ChatKind(c.kind), ReplyTo: c.reply, GifURL: c.gif}
			dc := DCChatMsg{T: DCTChatMsg, MsgID: id, Text: c.text, Kind: ChatKind(c.kind), ReplyTo: c.reply, GifURL: c.gif, SentAt: 1}
			relay, over := unifiedOutcome(body.Validate(NewValidator())), unifiedOutcome(dc.Validate(NewValidator()))
			if relay != over {
				t.Fatalf("relay %q, DataChannel %q", relay, over)
			}
			if (relay == "") != c.wantOK {
				t.Fatalf("outcome %q, want ok=%v", relay, c.wantOK)
			}
			if c.wantOK && body.Text != dc.Text {
				t.Fatalf("normalised text differs: %q and %q", body.Text, dc.Text)
			}
		})
	}
	speech := []struct {
		name, text, lang string
		at               int64
		wantOK           bool
	}{
		{"plain", "hello", "", 1, true},
		{"multi-line", "hello\nworld", "en-US", 1, true},
		{"text 1000", long(SpeechTextMaxLen), "", 0, true},
		{"text 1001", long(SpeechTextMaxLen + 1), "", 0, false},
		{"empty", " ", "", 0, false},
		{"tag", "hi", "it-IT", 1, true},
		{"tag with a singleton subtag", "hi", "en-a-bbb", 1, true},
		{"tag too long", "hi", "en-" + long(40), 1, false},
		{"tag one letter", "hi", "e", 1, false},
		{"tag with underscore", "hi", "en_US", 1, false},
		{"time max", "hi", "", maxSafeInteger, true},
		{"time over the JavaScript integer range", "hi", "", maxSafeInteger + 1, false},
		{"time negative", "hi", "", -1, false},
	}
	for _, c := range speech {
		t.Run("speech "+c.name, func(t *testing.T) {
			body := SpeechBody{Text: c.text, Lang: c.lang, At: c.at}
			dc := DCSpeech{T: DCTSpeech, Text: c.text, Lang: c.lang, At: c.at}
			relay, over := unifiedOutcome(body.Validate(NewValidator())), unifiedOutcome(dc.Validate(NewValidator()))
			if relay != over {
				t.Fatalf("relay %q, DataChannel %q", relay, over)
			}
			if (relay == "") != c.wantOK {
				t.Fatalf("outcome %q, want ok=%v", relay, c.wantOK)
			}
		})
	}
}

// TestUnifiedLanguageGrammars pins the two grammars of the specification: a
// speech language is a BCP-47 tag (IsBCP47Tag) wherever it appears, a catalogue
// code (IsTranslateLangCode) wherever a translation language appears, and every
// catalogue code is a tag.
func TestUnifiedLanguageGrammars(t *testing.T) {
	for _, s := range []string{"en", "it", "pt-BR", "zh-Hant-TW", "zh-TW", "fil", "haw-US", "en-US-x-a-b", "en-US-a1-b2-c3"} {
		if IsTranslateLangCode(s) && !IsBCP47Tag(s) {
			t.Errorf("%q is a catalogue code but not a tag", s)
		}
	}
	for _, s := range []string{"en-a-bbb", "en-u-ca-gregory", "cmn", "english"} {
		if IsBCP47Tag(s) == IsTranslateLangCode(s) && s != "cmn" {
			t.Errorf("%q: the two grammars should differ here", s)
		}
	}
	// A catalogue entry announced in session.welcome obeys the grammar of the request that uses it.
	for code, ok := range map[string]bool{"en": true, "zh-TW": true, "en-a-bbb": false, "english": false} {
		l := TranslationLang{Code: code, Name: "X"}
		if got := l.Validate(NewValidator()) == nil; got != ok {
			t.Errorf("TranslationLang %q accepted=%v, want %v", code, got, ok)
		}
		r := TranslateRequest{Text: "x", TargetLanguage: code}
		if got := r.Validate(NewValidator()) == nil; got != ok {
			t.Errorf("TranslateRequest %q accepted=%v, want %v", code, got, ok)
		}
	}
}

// TestUnifiedSealableRelayBodies pins the behaviour of chat.relay and caption.relay
// now that they go through sealableBody, the helper of every Sealable field.
func TestUnifiedSealableRelayBodies(t *testing.T) {
	msg := func(extra string) string {
		return `{"msgId":"` + t03ID(1) + `","text":"hi","kind":"text","private":false` + extra + `}`
	}
	speech := `{"text":"hi","final":true,"at":5}`
	chat := []t03Case{
		{name: "plaintext", js: `{"body":` + msg(``) + `}`},
		{name: "sealed", js: `{"body":` + t03Sealed + `}`},
		{name: "missing private", js: `{"body":{"msgId":"` + t03ID(1) + `","text":"hi","kind":"text"}}`, code: CodeProtocolInvalidPayload, field: "/payload/body/private"},
		{name: "null kind", js: `{"body":{"msgId":"` + t03ID(1) + `","text":"hi","kind":null,"private":false}}`, code: CodeProtocolInvalidPayload, field: "/payload/body/kind"},
		{name: "null body", js: `{"body":null}`, code: CodeProtocolInvalidPayload, field: "/payload/body"},
		{name: "body missing", js: `{}`, code: CodeProtocolInvalidPayload, field: "/payload/body"},
		{name: "nested too deep in an ignored member", js: `{"body":` + msg(`,"x":`+strings.Repeat("[", sealableBodyMaxDepth+1)+strings.Repeat("]", sealableBodyMaxDepth+1)) + `}`, code: CodeProtocolInvalidPayload, field: "/payload/body"},
		{name: "over 16 KiB", js: `{"body":` + msg(`,"pad":"`+strings.Repeat("a", ChatRelayBodyMaxBytes)+`"`) + `}`, code: CodeProtocolTooLarge, field: "/payload/body"},
		{name: "sealed over 16 KiB", js: `{"body":{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"` + strings.Repeat("A", ChatRelayBodyMaxBytes) + `"}}`, code: CodeProtocolTooLarge, field: "/payload/body"},
		{name: "foreign cipher", js: `{"body":{"enc":"A128GCM","iv":"AAAAAAAAAAAAAAAA","ct":"AAAAAAAAAAAAAAAAAAAAAA"}}`, code: CodeProtocolInvalidPayload, field: "/payload/body"},
	}
	t03Run(t, chat, (*ChatRelay).Validate)
	caption := []t03Case{
		{name: "plaintext", js: `{"body":` + speech + `}`},
		{name: "sealed", js: `{"body":` + t03Sealed + `}`},
		{name: "missing at", js: `{"body":{"text":"hi","final":true}}`, code: CodeProtocolInvalidPayload, field: "/payload/body/at"},
		{name: "missing final", js: `{"body":{"text":"hi","at":5}}`, code: CodeProtocolInvalidPayload, field: "/payload/body/final"},
		{name: "lang is optional", js: `{"body":{"text":"hi","final":false,"at":5,"lang":"en-a-bbb"}}`},
		{name: "at above the JavaScript integer range", js: `{"body":{"text":"hi","final":true,"at":9007199254740992}}`, code: CodeProtocolInvalidPayload, field: "/payload/body/at"},
		{name: "null body", js: `{"body":null}`, code: CodeProtocolInvalidPayload, field: "/payload/body"},
		{name: "over 8 KiB", js: `{"body":{"text":"hi","final":true,"at":5,"pad":"` + strings.Repeat("a", CaptionRelayBodyMaxBytes) + `"}}`, code: CodeProtocolTooLarge, field: "/payload/body"},
	}
	t03Run(t, caption, (*CaptionRelay).Validate)

	t.Run("invalid UTF-8 is refused", func(t *testing.T) {
		var c ChatRelay
		raw := []byte(`{"body":{"msgId":"` + t03ID(1) + `","text":"a` + "\xff" + `b","kind":"text","private":false}}`)
		if err := json.Unmarshal(raw, &c); err != nil {
			t.Fatal(err)
		}
		t03Expect(t, c.Validate(NewValidator()), CodeProtocolInvalidPayload, "/payload/body")
	})
	t.Run("canonical form, no HTML escaping, is idempotent", func(t *testing.T) {
		var c ChatRelay
		if err := json.Unmarshal([]byte(`{"body":{"private":false,"kind":"text","text":"  a <b> & c  ","msgId":"`+t03ID(1)+`","extra":1}}`), &c); err != nil {
			t.Fatal(err)
		}
		if err := c.Validate(NewValidator()); err != nil {
			t.Fatal(err)
		}
		want := `{"msgId":"` + t03ID(1) + `","text":"a <b> & c","kind":"text","private":false}`
		// encoding/json would write & as & only with HTML escaping; the canonical form must not.
		want = strings.ReplaceAll(want, `&`, `&`)
		if string(c.Body) != want {
			t.Fatalf("canonical body\n got %s\nwant %s", c.Body, want)
		}
		again := c
		again.Body = append(json.RawMessage(nil), c.Body...)
		if err := again.Validate(NewValidator()); err != nil || string(again.Body) != string(c.Body) {
			t.Fatalf("second pass: err=%v body=%s", err, again.Body)
		}
	})
	t.Run("the canonical form obeys the limit of the field", func(t *testing.T) {
		// A body at the limit stays at the limit: nothing in the canonical form is longer than the input.
		pad := ChatRelayBodyMaxBytes - len(msgWithPad(t03ID(1), 0))
		c := ChatRelay{Body: json.RawMessage(msgWithPad(t03ID(1), pad))}
		if len(c.Body) != ChatRelayBodyMaxBytes {
			t.Fatalf("fixture is %d bytes", len(c.Body))
		}
		err := c.Validate(NewValidator())
		if err != nil && BodyOf(err).Code != CodeProtocolTooLarge {
			t.Fatalf("unexpected error %v", err)
		}
		if err == nil && len(c.Body) > ChatRelayBodyMaxBytes {
			t.Fatalf("canonical body is %d bytes, over the limit", len(c.Body))
		}
	})
}

// msgWithPad is a plaintext ChatBody with an ignored member of pad bytes.
func msgWithPad(id string, pad int) string {
	return `{"msgId":"` + id + `","text":"hi","kind":"text","private":false,"x":"` + strings.Repeat("a", pad) + `"}`
}

// TestUnifiedControlCharacters: one definition of a control character, the C0 and C1
// ranges and DEL, for runes and for strings.
func TestUnifiedControlCharacters(t *testing.T) {
	for r, want := range map[rune]bool{0: true, 0x1F: true, ' ': false, 'a': false, 0x7E: false, 0x7F: true, 0x80: true, 0x9F: true, 0xA0: false, 0x2028: false} {
		if isControl(r) != want {
			t.Errorf("isControl(%U) = %v, want %v", r, !want, want)
		}
		if got := hasControl("x" + string(r) + "y"); got != want {
			t.Errorf("hasControl(%U) = %v, want %v", r, got, want)
		}
	}
}

// TestUnifiedIntegersStayInJavaScriptRange: every integer of the protocol is
// bounded by 2^53-1, the largest that JSON.parse reads exactly.
func TestUnifiedIntegersStayInJavaScriptRange(t *testing.T) {
	const over = maxSafeInteger + 1
	v := NewValidator()
	for name, err := range map[string]error{
		"room state createdAt":    (&RoomState{MaxParticipants: 8, CreatedAt: over, HostID: t02Peer1}).Validate(v),
		"peer joinedAt":           func() error { p := t02PeerInfo(t02Peer1, over); return p.Validate(v) }(),
		"lobby waitingSince":      (&LobbyEntry{PeerID: t02Peer1, DisplayName: "A", WaitingSince: over}).Validate(v),
		"session pong serverTime": (&SessionPong{ServerTime: over}).Validate(v),
		"poll createdAt":          (&PollView{ID: t03ID(1), Question: "q", CreatedAt: over, MyVote: -1, Options: []PollOptionView{{Text: "a"}, {Text: "b"}}}).CheckInvariants(v),
		"speech at":               (&SpeechBody{Text: "x", At: over}).Validate(v),
	} {
		if err == nil {
			t.Errorf("%s: %d accepted", name, over)
		}
	}
	for name, err := range map[string]error{
		"room state createdAt": (&RoomState{MaxParticipants: 8, CreatedAt: maxSafeInteger, HostID: t02Peer1}).Validate(v),
		"session pong":         (&SessionPong{ServerTime: maxSafeInteger}).Validate(v),
	} {
		if err != nil {
			t.Errorf("%s: 2^53-1 refused: %v", name, err)
		}
	}
}
