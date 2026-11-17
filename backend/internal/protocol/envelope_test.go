package protocol

import (
	"bytes"
	"encoding/json"
	"math/rand"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

const (
	envID1 = "0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b"
	envID2 = "0190a1b2-c3d4-7e5f-9a6b-7c8d9e0f1a2c"
)

func envDecode(t *testing.T, s string) (Envelope, error) {
	t.Helper()
	return DecodeEnvelope([]byte(s), DefaultDecodeLimits)
}

func TestEnvelopeDecodeValid(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want Envelope
	}{
		{
			"minimal",
			`{"id":"` + envID1 + `","type":"session.ping","timestamp":1}`,
			Envelope{ID: envID1, Type: "session.ping", Timestamp: 1},
		},
		{
			"full",
			`{"id":"` + envID1 + `","type":"webrtc.offer","roomId":"project-alpha","senderId":"` + envID2 +
				`","targetPeerId":"` + envID2 + `","payload":{"sdp":"v=0"},"timestamp":1700000000000,"ackOf":"` + envID2 + `"}`,
			Envelope{ID: envID1, Type: "webrtc.offer", RoomID: "project-alpha", SenderID: envID2,
				TargetPeerID: envID2, Payload: json.RawMessage(`{"sdp":"v=0"}`), Timestamp: 1700000000000, AckOf: envID2},
		},
		{
			"whitespace and null as absent",
			" \n{ \"id\" : \"" + envID1 + "\", \"type\":\"a.b\", \"roomId\":null, \"payload\":null, \"timestamp\":0 }\n",
			Envelope{ID: envID1, Type: "a.b"},
		},
		{
			"payload keeps its bytes",
			`{"id":"` + envID1 + `","type":"chat.send","payload": {"a": [1, 2], "b":"\u00e9"} ,"timestamp":5}`,
			Envelope{ID: envID1, Type: "chat.send", Payload: json.RawMessage(`{"a": [1, 2], "b":"\u00e9"}`), Timestamp: 5},
		},
		{
			"type with four segments",
			`{"id":"` + envID1 + `","type":"a.b.c.d","timestamp":5}`,
			Envelope{ID: envID1, Type: "a.b.c.d", Timestamp: 5},
		},
		{
			"breakout room id is not checked at decode time",
			`{"id":"` + envID1 + `","type":"room.join","roomId":"Login","timestamp":5}`,
			Envelope{ID: envID1, Type: "room.join", RoomID: "Login", Timestamp: 5},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := envDecode(t, tc.in)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Errorf("got %+v\nwant %+v", got, tc.want)
			}
		})
	}
}

func TestEnvelopeDecodeInvalid(t *testing.T) {
	ok := `"id":"` + envID1 + `","type":"a.b","timestamp":1`
	tests := []struct {
		name  string
		in    string
		code  ErrorCode
		field string
	}{
		{"empty", ``, CodeProtocolBadJSON, ""},
		{"blank", " \n\t ", CodeProtocolBadJSON, ""},
		{"array", `[]`, CodeProtocolBadJSON, ""},
		{"scalar", `"x"`, CodeProtocolBadJSON, ""},
		{"null", `null`, CodeProtocolBadJSON, ""},
		{"BOM", "\xef\xbb\xbf{" + ok + "}", CodeProtocolBadJSON, ""},
		{"truncated", `{"id":"` + envID1, CodeProtocolBadJSON, ""},
		{"trailing garbage", `{` + ok + `}x`, CodeProtocolBadJSON, ""},
		{"two objects", `{` + ok + `}{` + ok + `}`, CodeProtocolBadJSON, ""},
		{"trailing comma", `{` + ok + `,}`, CodeProtocolBadJSON, ""},
		{"invalid utf8 in string", "{" + ok + ",\"roomId\":\"a\xffb\"}", CodeProtocolBadJSON, ""},
		{"invalid utf8 in key", "{\"a\xc3\":1," + ok + "}", CodeProtocolBadJSON, ""},
		{"unbalanced", `{` + ok + `}}`, CodeProtocolBadJSON, ""},
		{"missing id", `{"type":"a.b","timestamp":1}`, CodeProtocolInvalidEnvelope, "/id"},
		{"id null", `{"id":null,"type":"a.b","timestamp":1}`, CodeProtocolInvalidEnvelope, "/id"},
		{"id number", `{"id":7,"type":"a.b","timestamp":1}`, CodeProtocolInvalidEnvelope, "/id"},
		{"id uppercase", `{"id":"` + strings.ToUpper(envID1) + `","type":"a.b","timestamp":1}`, CodeProtocolInvalidEnvelope, "/id"},
		{"id v4", `{"id":"0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b","type":"a.b","timestamp":1}`, CodeProtocolInvalidEnvelope, "/id"},
		{"id too long", `{"id":"` + strings.Repeat("a", 10000) + `","type":"a.b","timestamp":1}`, CodeProtocolInvalidEnvelope, "/id"},
		{"missing type", `{"id":"` + envID1 + `","timestamp":1}`, CodeProtocolInvalidEnvelope, "/type"},
		{"type uppercase", `{"id":"` + envID1 + `","type":"Room.Join","timestamp":1}`, CodeProtocolInvalidEnvelope, "/type"},
		{"type five segments", `{"id":"` + envID1 + `","type":"a.b.c.d.e","timestamp":1}`, CodeProtocolInvalidEnvelope, "/type"},
		{"type 49 chars", `{"id":"` + envID1 + `","type":"` + strings.Repeat("a", 49) + `","timestamp":1}`, CodeProtocolInvalidEnvelope, "/type"},
		{"type trailing dot", `{"id":"` + envID1 + `","type":"a.","timestamp":1}`, CodeProtocolInvalidEnvelope, "/type"},
		{"type object", `{"id":"` + envID1 + `","type":{},"timestamp":1}`, CodeProtocolInvalidEnvelope, "/type"},
		{"roomId number", `{` + ok + `,"roomId":5}`, CodeProtocolInvalidEnvelope, "/roomId"},
		{"roomId huge", `{` + ok + `,"roomId":"` + strings.Repeat("a", 129) + `"}`, CodeProtocolInvalidEnvelope, "/roomId"},
		{"senderId huge", `{` + ok + `,"senderId":"` + strings.Repeat("a", 65) + `"}`, CodeProtocolInvalidEnvelope, "/senderId"},
		{"target not uuid", `{` + ok + `,"targetPeerId":"peer-1"}`, CodeProtocolInvalidEnvelope, "/targetPeerId"},
		{"ackOf not uuid", `{` + ok + `,"ackOf":"x"}`, CodeProtocolInvalidEnvelope, "/ackOf"},
		{"payload array", `{` + ok + `,"payload":[]}`, CodeProtocolInvalidEnvelope, "/payload"},
		{"payload string", `{` + ok + `,"payload":"x"}`, CodeProtocolInvalidEnvelope, "/payload"},
		{"payload number", `{` + ok + `,"payload":1}`, CodeProtocolInvalidEnvelope, "/payload"},
		{"missing timestamp", `{"id":"` + envID1 + `","type":"a.b"}`, CodeProtocolInvalidEnvelope, "/timestamp"},
		{"timestamp null", `{"id":"` + envID1 + `","type":"a.b","timestamp":null}`, CodeProtocolInvalidEnvelope, "/timestamp"},
		{"timestamp float", `{"id":"` + envID1 + `","type":"a.b","timestamp":1.5}`, CodeProtocolInvalidEnvelope, "/timestamp"},
		{"timestamp exponent", `{"id":"` + envID1 + `","type":"a.b","timestamp":1e3}`, CodeProtocolInvalidEnvelope, "/timestamp"},
		{"timestamp string", `{"id":"` + envID1 + `","type":"a.b","timestamp":"1"}`, CodeProtocolInvalidEnvelope, "/timestamp"},
		{"timestamp negative", `{"id":"` + envID1 + `","type":"a.b","timestamp":-1}`, CodeProtocolInvalidEnvelope, "/timestamp"},
		{"timestamp overflow", `{"id":"` + envID1 + `","type":"a.b","timestamp":99999999999999999999}`, CodeProtocolInvalidEnvelope, "/timestamp"},
		{"unknown field", `{` + ok + `,"extra":1}`, CodeProtocolInvalidEnvelope, "/extra"},
		{"unknown field case", `{` + ok + `,"Payload":{}}`, CodeProtocolInvalidEnvelope, "/Payload"},
		{"unknown field escaped pointer", `{` + ok + `,"a/b~":1}`, CodeProtocolInvalidEnvelope, "/a~1b~0"},
		{"unknown field long key hides name", `{` + ok + `,"` + strings.Repeat("k", 5000) + `":1}`, CodeProtocolInvalidEnvelope, ""},
		{"unknown field first in stream order wins", `{` + ok + `,"zz":1,"bb":2}`, CodeProtocolInvalidEnvelope, "/zz"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, err := envDecode(t, tc.in)
			if err == nil {
				t.Fatal("expected an error")
			}
			body := BodyOf(err)
			if body.Code != tc.code || body.Field != tc.field {
				t.Errorf("got code=%q field=%q (%v), want code=%q field=%q", body.Code, body.Field, err, tc.code, tc.field)
			}
			if body.Message == "" || strings.Contains(body.Message, "kkkk") || strings.Contains(body.Message, "aaaa") {
				t.Errorf("message empty or echoes input: %q", body.Message)
			}
		})
	}
}

// TestEnvelopeDecodeTruncated feeds every prefix of valid frames: none may panic
// and every strict prefix is rejected as bad JSON.
func TestEnvelopeDecodeTruncated(t *testing.T) {
	frames := []string{
		`{"id":"` + envID1 + `","type":"webrtc.offer","roomId":"r","targetPeerId":"` + envID2 + `","payload":{"sdp":"v=0\n\u00e9\ud83d\ude00","n":[1,2,{"a":null}]},"timestamp":17}`,
		"{\"id\":\"" + envID1 + "\",\"type\":\"chat.send\",\"payload\":{\"t\":\"\u00e9\U0001f600\"},\"timestamp\":1}",
	}
	for _, f := range frames {
		if _, err := envDecode(t, f); err != nil {
			t.Fatalf("full frame rejected: %v", err)
		}
		for i := 0; i < len(f); i++ {
			_, err := DecodeEnvelope([]byte(f[:i]), DefaultDecodeLimits)
			if err == nil {
				t.Fatalf("prefix of %d bytes accepted: %q", i, f[:i])
			}
			if c := CodeOf(err); c != CodeProtocolBadJSON {
				t.Fatalf("prefix of %d bytes: code %q, want bad_json", i, c)
			}
		}
	}
}

func TestEnvelopeDecodeLimits(t *testing.T) {
	head := `{"id":"` + envID1 + `","type":"a.b","timestamp":1,"payload":`
	nest := func(n int) string { return head + strings.Repeat(`{"a":`, n) + `1` + strings.Repeat(`}`, n) + `}` }
	arr := func(n int) string { return head + `{"a":[` + strings.Repeat(`1,`, n) + `1]}}` }

	if _, err := envDecode(t, nest(31)); err != nil { // envelope object + 31 nested = depth 32
		t.Errorf("depth 32 rejected: %v", err)
	}
	if _, err := envDecode(t, nest(32)); CodeOf(err) != CodeProtocolBadJSON {
		t.Errorf("depth 33 accepted or wrong code: %v", err)
	}
	// A megabyte of opening brackets must be rejected early and cheaply.
	if _, err := envDecode(t, `{"payload":`+strings.Repeat(`[`, 1<<20)); CodeOf(err) != CodeProtocolBadJSON {
		t.Errorf("deep bracket bomb: %v", err)
	}
	if _, err := envDecode(t, arr(4000)); err != nil {
		t.Errorf("4000-element array rejected: %v", err)
	}
	if _, err := envDecode(t, arr(11000)); CodeOf(err) != CodeProtocolBadJSON {
		t.Errorf("token bomb accepted: %v", err)
	}
	// Types with a larger byte budget decode without the token limit.
	if _, err := DecodeEnvelope([]byte(arr(11000)), DecodeLimits{MaxDepth: MaxJSONDepth}); err != nil {
		t.Errorf("token limit not disabled: %v", err)
	}
	if _, err := DecodeEnvelope([]byte(nest(100)), DecodeLimits{}); err != nil {
		t.Errorf("zero limits must disable depth check: %v", err)
	}
}

func TestEnvelopeDecodeHostile(t *testing.T) {
	// 8 MiB string inside the payload: decodes (size limits belong to the reader) without panic.
	big := `{"id":"` + envID1 + `","type":"a.b","timestamp":1,"payload":{"s":"` + strings.Repeat("x", 8<<20) + `"}}`
	if _, err := envDecode(t, big); err != nil {
		t.Errorf("large payload: %v", err)
	}
	// Whitespace padding, escaped brackets and quotes inside strings must not confuse the scanner.
	tricky := `{"id":"` + envID1 + `","type":"a.b","timestamp":1,"payload":{"s":"\"]]]]}}}} \\\\","t":"{{{{[[[["}}`
	if _, err := envDecode(t, tricky); err != nil {
		t.Errorf("tricky strings: %v", err)
	}
	// Escaped quote right before the closing quote.
	if _, err := envDecode(t, `{"id":"`+envID1+`","type":"a.b","timestamp":1,"payload":{"s":"\\"}}`); err != nil {
		t.Errorf("escaped backslash at end of string: %v", err)
	}
	// NUL and control characters raw inside a string are invalid JSON.
	if _, err := envDecode(t, "{\"id\":\""+envID1+"\",\"type\":\"a.b\",\"timestamp\":1,\"roomId\":\"a\x00b\"}"); CodeOf(err) != CodeProtocolBadJSON {
		t.Errorf("raw NUL: %v", err)
	}
	// Lone surrogate escapes are valid JSON; the decoder must not panic.
	if _, err := envDecode(t, `{"id":"`+envID1+`","type":"a.b","timestamp":1,"roomId":"\ud800"}`); err != nil {
		t.Errorf("lone surrogate: %v", err)
	}
}

// TestEnvelopeDecodeRandom mutates valid frames at random: no panic, only
// registered codes, and anything accepted survives a re-encode round trip.
func TestEnvelopeDecodeRandom(t *testing.T) {
	seeds := []string{
		`{"id":"` + envID1 + `","type":"webrtc.ice","roomId":"r1","targetPeerId":"` + envID2 + `","payload":{"c":"candidate:1 1 udp"},"timestamp":17,"ackOf":"` + envID2 + `"}`,
		`{"id":"` + envID1 + `","type":"a.b","timestamp":1}`,
	}
	rng := rand.New(rand.NewSource(1))
	junk := []byte(`{}[]",:\ ` + "\x00\xff\xc3\n0-e.nulltruefalse")
	for i := 0; i < 30000; i++ {
		b := []byte(seeds[rng.Intn(len(seeds))])
		for m := rng.Intn(4) + 1; m > 0; m-- {
			p := rng.Intn(len(b))
			switch rng.Intn(3) {
			case 0:
				b[p] = junk[rng.Intn(len(junk))]
			case 1:
				b = append(b[:p], b[p+1:]...)
			default:
				b = append(b[:p], append([]byte{junk[rng.Intn(len(junk))]}, b[p:]...)...)
			}
			if len(b) == 0 {
				b = []byte("{")
			}
		}
		e, err := DecodeEnvelope(b, DefaultDecodeLimits)
		if err != nil {
			if c := CodeOf(err); c != CodeProtocolBadJSON && c != CodeProtocolInvalidEnvelope {
				t.Fatalf("input %q: unexpected code %q", b, c)
			}
			continue
		}
		enc, err := json.Marshal(e)
		if err != nil {
			t.Fatalf("input %q: re-encode: %v", b, err)
		}
		e2, err := DecodeEnvelope(enc, DefaultDecodeLimits)
		var compact bytes.Buffer // json.Marshal compacts RawMessage
		if len(e.Payload) > 0 {
			if err := json.Compact(&compact, e.Payload); err != nil {
				t.Fatalf("input %q: payload not valid JSON: %v", b, err)
			}
			e.Payload = compact.Bytes()
		}
		if err != nil || !reflect.DeepEqual(e, e2) {
			t.Fatalf("input %q: round trip differs: %v\n%+v\n%+v", b, err, e, e2)
		}
	}
}

func TestEnvelopeRoundTrip(t *testing.T) {
	in := Envelope{
		ID: envID1, Type: "poll.vote", RoomID: "r", TargetPeerID: envID2,
		Payload: json.RawMessage(`{"pollId":"x","choice":2}`), Timestamp: 42,
	}
	b, err := json.Marshal(in)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"id":"` + envID1 + `","type":"poll.vote","roomId":"r","targetPeerId":"` + envID2 + `","payload":{"pollId":"x","choice":2},"timestamp":42}`
	if string(b) != want {
		t.Errorf("encoded = %s\nwant      %s", b, want)
	}
	out, err := DecodeEnvelope(b, DefaultDecodeLimits)
	if err != nil || !reflect.DeepEqual(in, out) {
		t.Errorf("round trip: %v\n%+v\n%+v", err, in, out)
	}
	// Timestamp is always present, even when zero; empty optional fields are omitted.
	b, _ = json.Marshal(Envelope{ID: envID1, Type: "a.b"})
	if string(b) != `{"id":"`+envID1+`","type":"a.b","timestamp":0}` {
		t.Errorf("minimal encoding = %s", b)
	}
}

func TestEnvelopeValidateFromClient(t *testing.T) {
	e := Envelope{ID: envID1, Type: "a.b", SenderID: envID2}
	if err := e.ValidateFromClient(); err != nil {
		t.Fatalf("unexpected: %v", err)
	}
	if e.SenderID != "" {
		t.Error("senderId must be cleared (the server sets it)")
	}
	e = Envelope{ID: envID1, Type: "a.b", AckOf: envID2}
	err := e.ValidateFromClient()
	if b := BodyOf(err); b.Code != CodeProtocolInvalidEnvelope || b.Field != "/ackOf" {
		t.Errorf("ackOf from client: %+v", b)
	}
}

func TestEnvelopeCheckJSONShape(t *testing.T) {
	tests := []struct {
		name string
		in   string
		lim  DecodeLimits
		ok   bool
	}{
		{"empty ok", ``, DecodeLimits{}, true},
		{"depth equal", `[[[]]]`, DecodeLimits{MaxDepth: 3}, true},
		{"depth over", `[[[[]]]]`, DecodeLimits{MaxDepth: 3}, false},
		{"brackets in strings ignored", `["[[[[[[", "]]]]]"]`, DecodeLimits{MaxDepth: 1}, true},
		{"escaped quote", `["a\"[[[["]`, DecodeLimits{MaxDepth: 1}, true},
		{"tokens equal", `[1,2,3]`, DecodeLimits{MaxTokens: 4}, true},
		{"tokens over", `[1,2,3,4]`, DecodeLimits{MaxTokens: 4}, false},
		{"keys and values count", `{"a":1}`, DecodeLimits{MaxTokens: 3}, true},
		{"literals count", `[true,false,null]`, DecodeLimits{MaxTokens: 3}, false},
		{"number is one token", `[-12.5e+10]`, DecodeLimits{MaxTokens: 2}, true},
		{"unterminated string", `["abc`, DecodeLimits{}, false},
		{"dangling escape", `["abc\`, DecodeLimits{}, false},
		{"negative depth", `]`, DecodeLimits{}, false},
	}
	for _, tc := range tests {
		err := CheckJSONShape([]byte(tc.in), tc.lim)
		if (err == nil) != tc.ok {
			t.Errorf("%s: err=%v, want ok=%v", tc.name, err, tc.ok)
		}
		if err != nil && CodeOf(err) != CodeProtocolBadJSON {
			t.Errorf("%s: code %q", tc.name, CodeOf(err))
		}
	}
}

func TestEnvelopeDecodeAllocationsBounded(t *testing.T) {
	frame := []byte(`{"id":"` + envID1 + `","type":"chat.send","roomId":"r","payload":{"t":"hello"},"timestamp":1}`)
	allocs := testing.AllocsPerRun(50, func() {
		if _, err := DecodeEnvelope(frame, DefaultDecodeLimits); err != nil {
			t.Fatal(err)
		}
	})
	if allocs > 120 {
		t.Errorf("DecodeEnvelope allocs per run = %v, want <= 120", allocs)
	}
}

func TestEnvelopeDuplicateKeys(t *testing.T) {
	base := map[string]string{
		"id": `"` + envID1 + `"`, "type": `"a.b"`, "roomId": `"r"`, "senderId": `"` + envID2 + `"`,
		"targetPeerId": `"` + envID2 + `"`, "payload": `{"x":1}`, "timestamp": `1`, "ackOf": `"` + envID2 + `"`,
	}
	order := []string{"id", "type", "roomId", "senderId", "targetPeerId", "payload", "timestamp", "ackOf"}
	build := func(extra string) string {
		var parts []string
		for _, k := range order {
			parts = append(parts, `"`+k+`":`+base[k])
		}
		return `{` + strings.Join(parts, ",") + `,` + extra + `}`
	}
	for _, k := range order {
		for name, dup := range map[string]string{
			"same value": `"` + k + `":` + base[k],
			"null":       `"` + k + `":null`,
			"other":      `"` + k + `":{}`,
		} {
			_, err := envDecode(t, build(dup))
			if b := BodyOf(err); b.Code != CodeProtocolInvalidEnvelope || b.Field != "/"+k {
				t.Errorf("duplicate %s (%s): %+v", k, name, b)
			}
		}
	}
	// A duplicate spelled with escapes is the same key.
	_, err := envDecode(t, `{"id":"`+envID1+`","type":"a.b","timestamp":1,"\u0074ype":"chat.send"}`)
	if b := BodyOf(err); b.Code != CodeProtocolInvalidEnvelope || b.Field != "/type" {
		t.Errorf("escaped duplicate: %+v", b)
	}
	// The two exploits of the review: the second type must not win; null must not erase ackOf.
	_, err = envDecode(t, `{"id":"`+envID1+`","type":"transcribe.request","timestamp":1,"type":"chat.send"}`)
	if CodeOf(err) != CodeProtocolInvalidEnvelope {
		t.Errorf("type override accepted: %v", err)
	}
	_, err = envDecode(t, `{"id":"`+envID1+`","type":"a.b","timestamp":1,"ackOf":"`+envID2+`","ackOf":null}`)
	if CodeOf(err) != CodeProtocolInvalidEnvelope {
		t.Errorf("ackOf null override accepted: %v", err)
	}
	// "type" only inside the payload is not the envelope type.
	_, err = envDecode(t, `{"id":"`+envID1+`","timestamp":1,"payload":{"type":"chat.send"}}`)
	if b := BodyOf(err); b.Code != CodeProtocolInvalidEnvelope || b.Field != "/type" {
		t.Errorf("nested type: %+v", b)
	}
	// Duplicate keys inside the payload are the payload's business, not the envelope's.
	if _, err := envDecode(t, `{"id":"`+envID1+`","type":"a.b","timestamp":1,"payload":{"x":1,"x":2}}`); err != nil {
		t.Errorf("nested duplicates rejected: %v", err)
	}
}

func TestEnvelopeDecodeJSONWhitespaceOnly(t *testing.T) {
	core := `{"id":"` + envID1 + `","type":"a.b","timestamp":1}`
	for _, pad := range []string{"\u00a0", "\u0085", "\u2003", "\u3000", "\ufeff", "\v", "\f"} {
		for _, in := range []string{pad + core, core + pad} {
			if _, err := envDecode(t, in); CodeOf(err) != CodeProtocolBadJSON {
				t.Errorf("padding %+q accepted or wrong code: %v", pad, err)
			}
		}
	}
	if _, err := envDecode(t, " \t\r\n"+core+"\r\n\t "); err != nil {
		t.Errorf("JSON whitespace rejected: %v", err)
	}
}

func TestEnvelopeDecodeFor(t *testing.T) {
	frame := func(typ string, payload string) []byte {
		return []byte(`{"id":"` + envID1 + `","type":"` + typ + `","timestamp":1,"payload":` + payload + `}`)
	}
	limits := func(typ MessageType) (int, DecodeLimits, bool) {
		switch typ {
		case "chat.send":
			return 0, DefaultDecodeLimits, true // default 64 KiB, default tokens
		case "wb.object.upsert":
			return 640 << 10, DecodeLimits{MaxDepth: 16}, true // large, no token limit
		case "tiny.thing":
			return 64, DecodeLimits{MaxDepth: 2, MaxTokens: 4}, true
		}
		return 0, DecodeLimits{}, false
	}
	calls := 0
	counting := func(typ MessageType) (int, DecodeLimits, bool) { calls++; return limits(typ) }

	t.Run("known type decodes once and consults limitsFor once", func(t *testing.T) {
		e, err := DecodeEnvelopeFor(frame("chat.send", `{"t":"hi"}`), counting)
		if err != nil || e.Type != "chat.send" || string(e.Payload) != `{"t":"hi"}` {
			t.Fatalf("%+v %v", e, err)
		}
		if calls != 1 {
			t.Errorf("limitsFor called %d times", calls)
		}
	})
	t.Run("type after the payload still selects the limits", func(t *testing.T) {
		big := `{"payload":{"s":"` + strings.Repeat("x", DefaultMaxMessageBytes) + `"},"id":"` + envID1 + `","timestamp":1,"type":"chat.send"}`
		e, err := DecodeEnvelopeFor([]byte(big), limits)
		if CodeOf(err) != CodeProtocolTooLarge || e.ID != envID1 || e.Type != "chat.send" || e.Payload != nil {
			t.Errorf("%+v %v", e, err)
		}
		okBig := strings.Replace(big, "chat.send", "wb.object.upsert", 1)
		if _, err := DecodeEnvelopeFor([]byte(okBig), limits); err != nil {
			t.Errorf("large type rejected: %v", err)
		}
	})
	t.Run("size budget is per type", func(t *testing.T) {
		if _, err := DecodeEnvelopeFor(frame("tiny.thing", `{}`), limits); CodeOf(err) != CodeProtocolTooLarge {
			t.Errorf("tiny.thing: %v", err)
		}
		// Exactly at the limit passes, one byte more does not.
		fill := DefaultMaxMessageBytes - len(frame("chat.send", `{"s":""}`))
		atLimit := frame("chat.send", `{"s":"`+strings.Repeat("x", fill)+`"}`)
		if len(atLimit) != DefaultMaxMessageBytes {
			t.Fatalf("fixture has %d bytes", len(atLimit))
		}
		if _, err := DecodeEnvelopeFor(atLimit, limits); err != nil {
			t.Errorf("frame of exactly the budget rejected: %v", err)
		}
		over := frame("chat.send", `{"s":"`+strings.Repeat("x", fill+1)+`"}`)
		if _, err := DecodeEnvelopeFor(over, limits); CodeOf(err) != CodeProtocolTooLarge {
			t.Errorf("one byte over the budget accepted: %v", err)
		}
	})
	t.Run("unknown type", func(t *testing.T) {
		e, err := DecodeEnvelopeFor(frame("nope.nope", `{"a":1}`), limits)
		if CodeOf(err) != CodeProtocolUnknownType || e.ID != envID1 || e.Type != "nope.nope" || e.Payload != nil {
			t.Errorf("%+v %v", e, err)
		}
	})
	t.Run("token and depth budgets by type", func(t *testing.T) {
		manyTokens := frame("chat.send", `{"a":[`+strings.Repeat("1,", MaxDefaultJSONTokens)+`1]}`)
		if _, err := DecodeEnvelopeFor(manyTokens, limits); CodeOf(err) != CodeProtocolBadJSON {
			t.Errorf("default type token bomb: %v", err)
		}
		same := strings.Replace(string(manyTokens), "chat.send", "wb.object.upsert", 1)
		if _, err := DecodeEnvelopeFor([]byte(same), limits); err != nil {
			t.Errorf("large type has no token limit: %v", err)
		}
		deep := frame("wb.object.upsert", strings.Repeat(`{"a":`, 16)+`1`+strings.Repeat(`}`, 16))
		if _, err := DecodeEnvelopeFor(deep, limits); CodeOf(err) != CodeProtocolBadJSON {
			t.Errorf("per-type depth limit (16) not enforced: %v", err)
		}
		// The global depth limit applies regardless of the type.
		tooDeep := frame("wb.object.upsert", strings.Repeat(`[`, 40)+strings.Repeat(`]`, 40))
		anyType := func(MessageType) (int, DecodeLimits, bool) { return 1 << 20, DecodeLimits{}, true }
		if _, err := DecodeEnvelopeFor(tooDeep, anyType); CodeOf(err) != CodeProtocolBadJSON {
			t.Errorf("global depth limit: %v", err)
		}
	})
	t.Run("structural errors win before limits", func(t *testing.T) {
		bad := []string{``, `[]`, `{"id":"x","type":"chat.send","timestamp":1}`, `{"id":"` + envID1 + `","type":"Bad","timestamp":1}`}
		for _, in := range bad {
			_, err := DecodeEnvelopeFor([]byte(in), limits)
			if c := CodeOf(err); c != CodeProtocolBadJSON && c != CodeProtocolInvalidEnvelope {
				t.Errorf("%q: %v", in, err)
			}
		}
	})
}

// A 1 MiB frame whose first key is unknown is rejected after reading that key:
// the cost does not grow with the number of keys that follow.
func TestEnvelopeDecodeUnknownKeyFloodRejectedEarly(t *testing.T) {
	var b strings.Builder
	b.WriteString(`{"zzz":1`)
	for i := 0; b.Len() < 1<<20; i++ {
		b.WriteString(`,"k`)
		b.WriteString(strings.Repeat("a", i%7))
		b.WriteString(`":1`)
	}
	b.WriteString(`,"id":"` + envID1 + `","type":"a.b","timestamp":1}`)
	frame := []byte(b.String())
	if len(frame) < 1<<20 {
		t.Fatalf("frame too small: %d", len(frame))
	}
	small := DecodeLimits{MaxDepth: MaxJSONDepth}
	_, err := DecodeEnvelope(frame, small)
	if b := BodyOf(err); b.Code != CodeProtocolInvalidEnvelope || b.Field != "/zzz" {
		t.Fatalf("flood: %+v", b)
	}
	allocs := testing.AllocsPerRun(5, func() { _, _ = DecodeEnvelope(frame, small) })
	if allocs > 100 {
		t.Errorf("flood rejection allocates %v times: the walk did not stop at the first unknown key", allocs)
	}
	// Same when the flood is reached through DecodeEnvelopeFor.
	anyType := func(MessageType) (int, DecodeLimits, bool) { return 1 << 21, DecodeLimits{}, true }
	if _, err := DecodeEnvelopeFor(frame, anyType); CodeOf(err) != CodeProtocolInvalidEnvelope {
		t.Errorf("DecodeEnvelopeFor flood: %v", err)
	}
}

// An oversized frame is dropped as soon as id and type are known: the cost does
// not grow with the size of what follows.
func TestEnvelopeDecodeForTooLargeEarlyExit(t *testing.T) {
	limits := func(typ MessageType) (int, DecodeLimits, bool) {
		if typ == "chat.send" {
			return 0, DefaultDecodeLimits, true
		}
		return 0, DecodeLimits{}, false
	}
	big := []byte(`{"id":"` + envID1 + `","type":"chat.send","timestamp":1,"payload":{"s":"` + strings.Repeat("x", 1<<20) + `"}}`)
	e, err := DecodeEnvelopeFor(big, limits)
	if CodeOf(err) != CodeProtocolTooLarge || e.ID != envID1 || e.Type != "chat.send" || e.Payload != nil {
		t.Fatalf("%+v %v", e, err)
	}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	for i := 0; i < 20; i++ {
		_, _ = DecodeEnvelopeFor(big, limits)
	}
	runtime.ReadMemStats(&after)
	if per := (after.TotalAlloc - before.TotalAlloc) / 20; per > 64<<10 {
		t.Errorf("rejecting a 1 MiB frame allocated %d bytes per call; the rest of the frame is being read", per)
	}

	// Also for an unknown type, and when the rest of the frame is not even JSON.
	junk := []byte(`{"type":"nope.nope","id":"` + envID1 + `","payload":{"s":"` + strings.Repeat("x", 1<<20) + `" garbage`)
	if e, err := DecodeEnvelopeFor(junk, limits); CodeOf(err) != CodeProtocolUnknownType || e.ID != envID1 {
		t.Errorf("unknown type: %+v %v", e, err)
	}
	// The budget uses the first "type"; a later duplicate cannot lift it, and the frame is not processed.
	dup := []byte(`{"id":"` + envID1 + `","type":"chat.send","type":"wb.object.upsert","payload":{"s":"` + strings.Repeat("x", 1<<20) + `"}}`)
	if _, err := DecodeEnvelopeFor(dup, func(typ MessageType) (int, DecodeLimits, bool) {
		if typ == "wb.object.upsert" {
			return 2 << 20, DecodeLimits{}, true
		}
		return limits(typ)
	}); CodeOf(err) != CodeProtocolTooLarge {
		t.Errorf("duplicate type lifted the budget: %v", err)
	}
	// A within-budget duplicate type is still an invalid envelope.
	small := []byte(`{"id":"` + envID1 + `","type":"chat.send","type":"chat.send","timestamp":1}`)
	if _, err := DecodeEnvelopeFor(small, limits); CodeOf(err) != CodeProtocolInvalidEnvelope {
		t.Errorf("duplicate type within budget: %v", err)
	}
}

func BenchmarkEnvelopeDecodeForTooLarge(b *testing.B) {
	limits := func(MessageType) (int, DecodeLimits, bool) { return 0, DefaultDecodeLimits, true }
	frame := []byte(`{"id":"` + envID1 + `","type":"chat.send","timestamp":1,"payload":{"s":"` + strings.Repeat("x", 1<<20) + `"}}`)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		_, _ = DecodeEnvelopeFor(frame, limits)
	}
}
