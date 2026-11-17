package protocol

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// ---- file ------------------------------------------------------------------

func TestPayloadsFileMeta(t *testing.T) {
	t03Run(t, []t03Case{
		{name: "valid", js: `{"name":"report final.pdf","size":1024,"mime":"application/pdf","sha256":true}`},
		{name: "unicode name", js: `{"name":"résumé 日本語.txt","size":1,"mime":""}`},
		{name: "255 code points", js: `{"name":"` + repeatStr("é", 255) + `","size":1,"mime":"text/plain"}`},
		{name: "256 code points", js: `{"name":"` + repeatStr("é", 256) + `","size":1,"mime":"text/plain"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "empty name", js: `{"name":"","size":1,"mime":"text/plain"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "blank name", js: `{"name":"   ","size":1,"mime":"text/plain"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "backslash", js: `{"name":"a\\b","size":1,"mime":"x"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "slash", js: `{"name":"a/b","size":1,"mime":"x"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "question mark", js: `{"name":"a?b","size":1,"mime":"x"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "asterisk", js: `{"name":"a*b","size":1,"mime":"x"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "pipe", js: `{"name":"a|b","size":1,"mime":"x"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "colon", js: `{"name":"a:b","size":1,"mime":"x"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "quote", js: `{"name":"a\"b","size":1,"mime":"x"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "less than", js: `{"name":"a<b","size":1,"mime":"x"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "greater than", js: `{"name":"a>b","size":1,"mime":"x"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "control character", js: `{"name":"a\u0001b","size":1,"mime":"x"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "newline", js: `{"name":"a\nb","size":1,"mime":"x"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "DEL", js: `{"name":"a\u007fb","size":1,"mime":"x"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "C1 control", js: `{"name":"a\u0085b","size":1,"mime":"x"}`, code: CodeFileInvalidName, field: "/payload/name"},
		{name: "size 0", js: `{"name":"a","size":0,"mime":"x"}`, code: CodeProtocolInvalidPayload, field: "/payload/size"},
		{name: "negative size", js: `{"name":"a","size":-5,"mime":"x"}`, code: CodeProtocolInvalidPayload, field: "/payload/size"},
		{name: "size at the limit", js: fmt.Sprintf(`{"name":"a","size":%d,"mime":"x"}`, FileBytesMaxDefault)},
		{name: "size over the limit", js: fmt.Sprintf(`{"name":"a","size":%d,"mime":"x"}`, FileBytesMaxDefault+1), code: CodeFileTooLarge, field: "/payload/size"},
		{name: "mime 127", js: `{"name":"a","size":1,"mime":"` + repeatStr("m", 127) + `"}`},
		{name: "mime 128", js: `{"name":"a","size":1,"mime":"` + repeatStr("m", 128) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/mime"},
		{name: "mime with parameters", js: `{"name":"a","size":1,"mime":"text/plain; charset=utf-8"}`},
		{name: "mime with a control", js: `{"name":"a","size":1,"mime":"text/plain\r\nX: y"}`, code: CodeProtocolInvalidPayload, field: "/payload/mime"},
	}, (*FileMeta).Validate)

	t.Run("bidi override is stripped, not rejected", func(t *testing.T) {
		m := FileMeta{Name: "evil\u202egnp.exe", Size: 1}
		if err := m.Validate(NewValidator()); err != nil || m.Name != "evilgnp.exe" {
			t.Fatalf("name=%q err=%v", m.Name, err)
		}
	})
	t.Run("configured limit", func(t *testing.T) {
		m := FileMeta{Name: "a", Size: 5000}
		t03Expect(t, m.ValidateMax(NewValidator(), 5000), "", "")
		t03Expect(t, m.ValidateMax(NewValidator(), 4999), CodeFileTooLarge, "/payload/size")
	})
}

func TestPayloadsFileMetaMsg(t *testing.T) {
	id := t03TransferID(7)
	t03Run(t, []t03Case{
		{name: "plaintext", js: `{"transferId":"` + id + `","meta":{"name":"a.txt","size":10,"mime":"text/plain"}}`},
		{name: "sealed", js: `{"transferId":"` + id + `","meta":` + t03Sealed + `}`},
		{name: "sealed skips name rules", js: `{"transferId":"` + id + `","meta":` + t03Sealed + `}`},
		{name: "bad transfer id", js: `{"transferId":"XYZ","meta":` + t03Sealed + `}`, code: CodeProtocolInvalidPayload, field: "/payload/transferId"},
		{name: "uppercase transfer id", js: `{"transferId":"` + strings.ToUpper(t03TransferID(255)) + `","meta":` + t03Sealed + `}`, code: CodeProtocolInvalidPayload, field: "/payload/transferId"},
		{name: "plaintext bad name", js: `{"transferId":"` + id + `","meta":{"name":"a/b","size":10,"mime":"x"}}`, code: CodeFileInvalidName, field: "/payload/meta/name"},
		{name: "plaintext too large", js: fmt.Sprintf(`{"transferId":"%s","meta":{"name":"a","size":%d,"mime":"x"}}`, id, FileBytesMaxDefault+1), code: CodeFileTooLarge, field: "/payload/meta/size"},
		{name: "meta missing", js: `{"transferId":"` + id + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/meta"},
		{name: "meta null", js: `{"transferId":"` + id + `","meta":null}`, code: CodeProtocolInvalidPayload, field: "/payload/meta"},
		{name: "meta empty", js: `{"transferId":"` + id + `","meta":{}}`, code: CodeProtocolInvalidPayload, field: "/payload/meta/name"},
		{name: "meta without mime", js: `{"transferId":"` + id + `","meta":{"name":"a","size":1}}`, code: CodeProtocolInvalidPayload, field: "/payload/meta/mime"},
		{name: "meta with an empty mime", js: `{"transferId":"` + id + `","meta":{"name":"a","size":1,"mime":""}}`},
		{name: "meta without size", js: `{"transferId":"` + id + `","meta":{"name":"a"}}`, code: CodeProtocolInvalidPayload, field: "/payload/meta/size"},
		{name: "sealed malformed", js: `{"transferId":"` + id + `","meta":{"enc":"A256GCM"}}`, code: CodeProtocolInvalidPayload, field: "/payload/meta"},
	}, (*FileMetaMsg).Validate)
}

func TestPayloadsFileAborts(t *testing.T) {
	cases := []t03Case{
		{name: "valid", js: `{"transferId":"` + t03TransferID(1) + `"}`},
		{name: "31 chars", js: `{"transferId":"` + repeatStr("a", 31) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/transferId"},
		{name: "33 chars", js: `{"transferId":"` + repeatStr("a", 33) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/transferId"},
	}
	t.Run("file.abort", func(t *testing.T) { t03Run(t, cases, (*FileAbort).Validate) })
	t.Run("file.receive_abort", func(t *testing.T) { t03Run(t, cases, (*FileReceiveAbort).Validate) })
}

// ---- player ----------------------------------------------------------------

func TestPayloadsPlayerOpen(t *testing.T) {
	bad := func(name, url string) t03Case {
		return t03Case{name: name, js: `{"url":"` + url + `"}`, code: CodePlayerInvalidURL, field: "/payload/url"}
	}
	t03Run(t, []t03Case{
		{name: "youtube", js: `{"url":"https://www.youtube.com/watch?v=dQw4w9WgXcQ"}`},
		{name: "http mp4", js: `{"url":"http://example.com/a.mp4"}`},
		{name: "public ipv4", js: `{"url":"https://8.8.8.8/a.webm"}`},
		{name: "2048 bytes", js: `{"url":"https://example.com/` + repeatStr("a", 2048-len("https://example.com/")) + `"}`},
		bad("2049 bytes", "https://example.com/"+repeatStr("a", 2049-len("https://example.com/"))),
		bad("empty", ""),
		bad("ftp", "ftp://example.com/a.mp4"),
		bad("javascript", "javascript:alert(1)"),
		bad("data", "data:video/mp4;base64,AAAA"),
		bad("file", "file:///etc/passwd"),
		bad("no scheme", "example.com/a.mp4"),
		bad("localhost", "http://localhost/a.mp4"),
		bad("subdomain of localhost", "http://app.localhost/a.mp4"),
		bad("loopback", "http://127.0.0.1/a.mp4"),
		bad("private 10", "http://10.0.0.5/a.mp4"),
		bad("private 192.168", "http://192.168.0.1/a.mp4"),
		bad("link-local metadata", "http://169.254.169.254/latest/meta-data"),
		bad("ipv6 loopback", "http://[::1]/a.mp4"),
		bad("ipv4-mapped loopback", "http://[::ffff:127.0.0.1]/a.mp4"),
		bad("decimal ip", "http://2130706433/a.mp4"),
		bad("credentials", "http://user:pass@example.com/a.mp4"),
		bad("space", "http://example.com/a b.mp4"),
	}, (*PlayerOpen).Validate)
}

func TestPayloadsPlayerClose(t *testing.T) {
	if err := (PlayerClose{}).Validate(NewValidator()); err != nil {
		t.Fatal(err)
	}
}

// ---- geo -------------------------------------------------------------------

func TestPayloadsGeoRequest(t *testing.T) {
	t03Run(t, []t03Case{
		{name: "valid", js: `{"requestId":"` + t03ID(3) + `"}`},
		{name: "not a uuid", js: `{"requestId":"req-1"}`, code: CodeProtocolInvalidPayload, field: "/payload/requestId"},
		{name: "uuid v4", js: `{"requestId":"123e4567-e89b-42d3-a456-426614174000"}`, code: CodeProtocolInvalidPayload, field: "/payload/requestId"},
	}, (*GeoRequest).Validate)
}

func TestPayloadsGeoGrant(t *testing.T) {
	id := t03ID(3)
	g := func(pos string) string { return `{"requestId":"` + id + `","position":` + pos + `}` }
	t03Run(t, []t03Case{
		{name: "valid", js: g(`{"lat":45.4642,"lon":9.19,"accuracy":12.5,"timestamp":1700000000000}`)},
		{name: "with altitude", js: g(`{"lat":-90,"lon":180,"accuracy":0,"altitude":-12.5,"timestamp":0}`)},
		{name: "accuracy at the limit", js: g(`{"lat":0,"lon":0,"accuracy":100000,"timestamp":1}`)},
		{name: "sealed", js: g(t03Sealed)},
		{name: "lat over", js: g(`{"lat":90.0001,"lon":0,"accuracy":1,"timestamp":1}`), code: CodeProtocolInvalidPayload, field: "/payload/position/lat"},
		{name: "lat under", js: g(`{"lat":-91,"lon":0,"accuracy":1,"timestamp":1}`), code: CodeProtocolInvalidPayload, field: "/payload/position/lat"},
		{name: "lon over", js: g(`{"lat":0,"lon":180.5,"accuracy":1,"timestamp":1}`), code: CodeProtocolInvalidPayload, field: "/payload/position/lon"},
		{name: "lon under", js: g(`{"lat":0,"lon":-181,"accuracy":1,"timestamp":1}`), code: CodeProtocolInvalidPayload, field: "/payload/position/lon"},
		{name: "accuracy negative", js: g(`{"lat":0,"lon":0,"accuracy":-1,"timestamp":1}`), code: CodeProtocolInvalidPayload, field: "/payload/position/accuracy"},
		{name: "accuracy over", js: g(`{"lat":0,"lon":0,"accuracy":100001,"timestamp":1}`), code: CodeProtocolInvalidPayload, field: "/payload/position/accuracy"},
		{name: "timestamp negative", js: g(`{"lat":0,"lon":0,"accuracy":1,"timestamp":-1}`), code: CodeProtocolInvalidPayload, field: "/payload/position/timestamp"},
		{name: "position missing", js: `{"requestId":"` + id + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/position"},
		{name: "bad request id", js: `{"requestId":"x","position":` + t03Sealed + `}`, code: CodeProtocolInvalidPayload, field: "/payload/requestId"},
		{name: "position null", js: g(`null`), code: CodeProtocolInvalidPayload, field: "/payload/position"},
		{name: "position empty", js: g(`{}`), code: CodeProtocolInvalidPayload, field: "/payload/position/lat"},
		{name: "position without timestamp", js: g(`{"lat":1,"lon":1,"accuracy":1}`), code: CodeProtocolInvalidPayload, field: "/payload/position/timestamp"},
		{name: "position with a null lon", js: g(`{"lat":1,"lon":null,"accuracy":1,"timestamp":1}`), code: CodeProtocolInvalidPayload, field: "/payload/position/lon"},
		{name: "position at exactly 0,0", js: g(`{"lat":0,"lon":0,"accuracy":0,"timestamp":0}`)},
		{name: "position of the wrong type", js: g(`{"lat":"north","lon":0,"accuracy":1,"timestamp":1}`), code: CodeProtocolInvalidPayload, field: "/payload/position"},
	}, (*GeoGrant).Validate)
}

func TestPayloadsGeoDeny(t *testing.T) {
	id := t03ID(3)
	t03Run(t, []t03Case{
		{name: "denied", js: `{"requestId":"` + id + `","reason":"denied"}`},
		{name: "unavailable", js: `{"requestId":"` + id + `","reason":"unavailable"}`},
		{name: "timeout", js: `{"requestId":"` + id + `","reason":"timeout"}`},
		{name: "unknown reason", js: `{"requestId":"` + id + `","reason":"later"}`, code: CodeProtocolInvalidPayload, field: "/payload/reason"},
		{name: "no reason", js: `{"requestId":"` + id + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/reason"},
		{name: "bad request id", js: `{"requestId":"","reason":"denied"}`, code: CodeProtocolInvalidPayload, field: "/payload/requestId"},
	}, (*GeoDeny).Validate)
}

// ---- poll ------------------------------------------------------------------

func TestPayloadsPollCreate(t *testing.T) {
	opts := func(n int) string {
		var o []string
		for i := 0; i < n; i++ {
			o = append(o, fmt.Sprintf("%q", fmt.Sprintf("option %d", i)))
		}
		return "[" + strings.Join(o, ",") + "]"
	}
	t03Run(t, []t03Case{
		{name: "valid", js: `{"question":"Lunch?","options":["Pizza","Sushi"],"anonymous":false}`},
		{name: "anonymous", js: `{"question":"Lunch?","options":["Pizza","Sushi"],"anonymous":true}`},
		{name: "300 code points", js: `{"question":"` + repeatStr("q", 300) + `","options":["a","b"],"anonymous":false}`},
		{name: "301 code points", js: `{"question":"` + repeatStr("q", 301) + `","options":["a","b"],"anonymous":false}`, code: CodeProtocolInvalidPayload, field: "/payload/question"},
		{name: "empty question", js: `{"question":"","options":["a","b"],"anonymous":false}`, code: CodePollQuestionRequired, field: "/payload/question"},
		{name: "blank question", js: `{"question":" \u200b ","options":["a","b"],"anonymous":false}`, code: CodePollQuestionRequired, field: "/payload/question"},
		{name: "10 options", js: `{"question":"q","options":` + opts(10) + `,"anonymous":false}`},
		{name: "11 options", js: `{"question":"q","options":` + opts(11) + `,"anonymous":false}`, code: CodePollInvalidOptions, field: "/payload/options"},
		{name: "1 option", js: `{"question":"q","options":["a"],"anonymous":false}`, code: CodePollInvalidOptions, field: "/payload/options"},
		{name: "no options", js: `{"question":"q","options":[],"anonymous":false}`, code: CodePollInvalidOptions, field: "/payload/options"},
		{name: "option 120", js: `{"question":"q","options":["` + repeatStr("o", 120) + `","b"],"anonymous":false}`},
		{name: "option 121", js: `{"question":"q","options":["a","` + repeatStr("o", 121) + `"],"anonymous":false}`, code: CodeProtocolInvalidPayload, field: "/payload/options/1"},
		{name: "empty options are dropped", js: `{"question":"q","options":["a","","  ","b"],"anonymous":false}`},
		{name: "only empty options", js: `{"question":"q","options":["","  "],"anonymous":false}`, code: CodePollInvalidOptions, field: "/payload/options"},
		{name: "duplicates collapse below the minimum", js: `{"question":"q","options":["Yes","yes","YES"],"anonymous":false}`, code: CodePollInvalidOptions, field: "/payload/options"},
		{name: "duplicates collapse but two remain", js: `{"question":"q","options":["Yes","yes","No"],"anonymous":false}`},
		{name: "duplicates after normalisation", js: `{"question":"q","options":["e\u0301","é"],"anonymous":false}`, code: CodePollInvalidOptions, field: "/payload/options"},
		{name: "duplicates ignoring stripped characters", js: `{"question":"q","options":["a\u200bb","AB"],"anonymous":false}`, code: CodePollInvalidOptions, field: "/payload/options"},
		{name: "20 raw entries", js: `{"question":"q","options":` + opts(20) + `,"anonymous":false}`, code: CodePollInvalidOptions, field: "/payload/options"},
	}, (*PollCreate).Validate)

	t.Run("cleaned list", func(t *testing.T) {
		p := PollCreate{Question: "  Q\u202e?  ", Options: []string{" Yes ", "", "yes", "No", "NO", "Maybe"}}
		if err := p.Validate(NewValidator()); err != nil {
			t.Fatal(err)
		}
		if p.Question != "Q?" || strings.Join(p.Options, "|") != "Yes|No|Maybe" {
			t.Fatalf("got %q %q", p.Question, p.Options)
		}
	})
	t.Run("only the first 20 raw entries are inspected", func(t *testing.T) {
		raw := make([]string, 0, 40)
		raw = append(raw, "a", "b")
		for len(raw) < 20 {
			raw = append(raw, "") // empty entries use up the budget
		}
		raw = append(raw, "c", "d", "e") // beyond the 20th entry: ignored
		p := PollCreate{Question: "q", Options: raw}
		if err := p.Validate(NewValidator()); err != nil {
			t.Fatal(err)
		}
		if strings.Join(p.Options, "|") != "a|b" {
			t.Fatalf("got %q", p.Options)
		}
	})
	t.Run("case folding is Unicode aware", func(t *testing.T) {
		for _, pair := range [][2]string{{"Straße", "STRASSE"}, {"k", "K"}, {"σ", "ς"}} {
			p := PollCreate{Question: "q", Options: []string{pair[0], pair[1], "other"}}
			if err := p.Validate(NewValidator()); err != nil {
				t.Fatal(err)
			}
			want := 3
			if strings.EqualFold(pair[0], pair[1]) {
				want = 2
			}
			if len(p.Options) != want {
				t.Errorf("%q vs %q: %d options, want %d", pair[0], pair[1], len(p.Options), want)
			}
		}
	})
	t.Run("oversized entries", func(t *testing.T) {
		huge := repeatStr("x", 5_000_000)
		inside := PollCreate{Question: "q", Options: []string{"a", "b", huge}}
		t03Expect(t, inside.Validate(NewValidator()), CodeProtocolInvalidPayload, "/payload/options/2")
		beyond := PollCreate{Question: "q", Options: append(append([]string{"a", "b"}, make([]string, 18)...), huge)}
		t03Expect(t, beyond.Validate(NewValidator()), "", "") // the 21st entry is never looked at
	})
}

func TestPayloadsPollVoteAndRef(t *testing.T) {
	id := t03ID(5)
	t03Run(t, []t03Case{
		{name: "vote 0", js: `{"pollId":"` + id + `","option":0}`},
		{name: "vote 9", js: `{"pollId":"` + id + `","option":9}`},
		{name: "retract", js: `{"pollId":"` + id + `","option":-1}`},
		{name: "option 10", js: `{"pollId":"` + id + `","option":10}`, code: CodePollInvalidOption, field: "/payload/option"},
		{name: "option -2", js: `{"pollId":"` + id + `","option":-2}`, code: CodePollInvalidOption, field: "/payload/option"},
		{name: "bad poll id", js: `{"pollId":"p1","option":0}`, code: CodeProtocolInvalidPayload, field: "/payload/pollId"},
	}, (*PollVote).Validate)
	t03Run(t, []t03Case{
		{name: "valid", js: `{"pollId":"` + id + `"}`},
		{name: "bad poll id", js: `{"pollId":"` + strings.ToUpper(id) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/pollId"},
	}, (*PollRef).Validate)
	if err := (PollListRequest{}).Validate(NewValidator()); err != nil {
		t.Fatal(err)
	}
}

// ---- breakout --------------------------------------------------------------

func TestPayloadsBreakoutOpen(t *testing.T) {
	names := func(n int) string {
		var o []string
		for i := 0; i < n; i++ {
			o = append(o, fmt.Sprintf(`"Room %d"`, i+1))
		}
		return "[" + strings.Join(o, ",") + "]"
	}
	p1, p2 := t03ID(11), t03ID(12)
	t03Run(t, []t03Case{
		{name: "valid", js: `{"rooms":["Alpha","Beta"],"durationMin":30,"allowReturn":true,"assignments":{"` + p1 + `":0,"` + p2 + `":1}}`},
		{name: "no assignments", js: `{"rooms":["Alpha"],"durationMin":0,"allowReturn":false,"assignments":{}}`},
		{name: "assignments absent", js: `{"rooms":["Alpha"],"durationMin":0,"allowReturn":false}`},
		{name: "20 rooms", js: `{"rooms":` + names(20) + `,"durationMin":1,"allowReturn":false,"assignments":{}}`},
		{name: "21 rooms", js: `{"rooms":` + names(21) + `,"durationMin":1,"allowReturn":false,"assignments":{}}`, code: CodeProtocolInvalidPayload, field: "/payload/rooms"},
		{name: "no rooms", js: `{"rooms":[],"durationMin":1,"allowReturn":false,"assignments":{}}`, code: CodeProtocolInvalidPayload, field: "/payload/rooms"},
		{name: "empty name is allowed", js: `{"rooms":[""],"durationMin":1,"allowReturn":false,"assignments":{}}`},
		{name: "name 40", js: `{"rooms":["` + repeatStr("n", 40) + `"],"durationMin":1,"allowReturn":false,"assignments":{}}`},
		{name: "name 41", js: `{"rooms":["a","` + repeatStr("n", 41) + `"],"durationMin":1,"allowReturn":false,"assignments":{}}`, code: CodeProtocolInvalidPayload, field: "/payload/rooms/1"},
		{name: "name with a newline", js: `{"rooms":["a\nb"],"durationMin":1,"allowReturn":false,"assignments":{}}`},
		{name: "duration 240", js: `{"rooms":["a"],"durationMin":240,"allowReturn":false,"assignments":{}}`},
		{name: "duration 241", js: `{"rooms":["a"],"durationMin":241,"allowReturn":false,"assignments":{}}`, code: CodeProtocolInvalidPayload, field: "/payload/durationMin"},
		{name: "duration negative", js: `{"rooms":["a"],"durationMin":-1,"allowReturn":false,"assignments":{}}`, code: CodeProtocolInvalidPayload, field: "/payload/durationMin"},
		{name: "assignment to an unknown room", js: `{"rooms":["a","b"],"durationMin":0,"allowReturn":false,"assignments":{"` + p1 + `":2}}`, code: CodeProtocolInvalidPayload, field: "/payload/assignments"},
		{name: "assignment to the main room index", js: `{"rooms":["a"],"durationMin":0,"allowReturn":false,"assignments":{"` + p1 + `":-1}}`, code: CodeProtocolInvalidPayload, field: "/payload/assignments"},
		{name: "assignment key is not a peerId", js: `{"rooms":["a"],"durationMin":0,"allowReturn":false,"assignments":{"bob":0}}`, code: CodeProtocolInvalidPayload, field: "/payload/assignments"},
	}, (*BreakoutOpen).Validate)

	t.Run("assignment count", func(t *testing.T) {
		mk := func(n int) *BreakoutOpen {
			b := &BreakoutOpen{Rooms: []string{"a"}, Assignments: map[string]int{}}
			for i := 0; i < n; i++ {
				b.Assignments[t03ID(1000+i)] = 0
			}
			return b
		}
		t03Expect(t, mk(BreakoutAssignmentsMax).Validate(NewValidator()), "", "")
		t03Expect(t, mk(BreakoutAssignmentsMax+1).Validate(NewValidator()), CodeProtocolInvalidPayload, "/payload/assignments")
	})
	t.Run("error does not echo the hostile key", func(t *testing.T) {
		key := repeatStr("k", 4000)
		err := (&BreakoutOpen{Rooms: []string{"a"}, Assignments: map[string]int{key: 0}}).Validate(NewValidator())
		if err == nil || strings.Contains(err.Error(), key) {
			t.Fatalf("err=%v", err)
		}
	})
}

func TestPayloadsBreakoutMoveJoin(t *testing.T) {
	cases := []t03Case{
		{name: "0", js: `{"roomIndex":0}`},
		{name: "19", js: `{"roomIndex":19}`},
		{name: "main", js: `{"roomIndex":-1}`},
		{name: "20", js: `{"roomIndex":20}`, code: CodeProtocolInvalidPayload, field: "/payload/roomIndex"},
		{name: "-2", js: `{"roomIndex":-2}`, code: CodeProtocolInvalidPayload, field: "/payload/roomIndex"},
	}
	t.Run("breakout.move", func(t *testing.T) { t03Run(t, cases, (*BreakoutMoveReq).Validate) })
	t.Run("breakout.join", func(t *testing.T) { t03Run(t, cases, (*BreakoutJoin).Validate) })
}

func TestPayloadsBreakoutBroadcast(t *testing.T) {
	t03Run(t, []t03Case{
		{name: "all rooms", js: `{"message":"Five minutes left"}`},
		{name: "one room", js: `{"message":"hi","roomIndex":2}`},
		{name: "main room", js: `{"message":"hi","roomIndex":-1}`},
		{name: "multi-line", js: `{"message":"a\nb"}`},
		{name: "300", js: `{"message":"` + repeatStr("m", 300) + `"}`},
		{name: "301", js: `{"message":"` + repeatStr("m", 301) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/message"},
		{name: "empty", js: `{"message":""}`, code: CodeBreakoutMessageRequired, field: "/payload/message"},
		{name: "blank", js: `{"message":"  \u202e  "}`, code: CodeBreakoutMessageRequired, field: "/payload/message"},
		{name: "room index over", js: `{"message":"hi","roomIndex":20}`, code: CodeProtocolInvalidPayload, field: "/payload/roomIndex"},
		{name: "room index under", js: `{"message":"hi","roomIndex":-2}`, code: CodeProtocolInvalidPayload, field: "/payload/roomIndex"},
	}, (*BreakoutBroadcast).Validate)
}

func TestPayloadsBreakoutEmptyRequests(t *testing.T) {
	for name, v := range map[string]interface{ Validate(*Validator) error }{
		"breakout.state":  BreakoutStateRequest{},
		"breakout.close":  BreakoutClose{},
		"breakout.return": BreakoutReturn{},
		"breakout.help":   BreakoutHelpReq{},
	} {
		if err := v.Validate(NewValidator()); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// ---- ai --------------------------------------------------------------------

func t03Excerpt(n int) string {
	var l []string
	for i := 0; i < n; i++ {
		l = append(l, fmt.Sprintf(`{"peerId":"%s","text":"line %d","at":1700000000000}`, t03ID(i+1), i))
	}
	return "[" + strings.Join(l, ",") + "]"
}

func TestPayloadsAIRequest(t *testing.T) {
	t03Run(t, []t03Case{
		{name: "minimal", js: `{"prompt":"hello"}`},
		{name: "full", js: `{"requestId":"` + t03ID(1) + `","prompt":"summarise","capability":"summarize","providerId":"ollama","model":"llama3.1:8b","excerpt":` + t03Excerpt(2) + `,"params":{"temperature":0.7,"maxTokens":512}}`},
		{name: "chat capability", js: `{"prompt":"hello","capability":"chat"}`},
		{name: "prompt 8000", js: `{"prompt":"` + repeatStr("p", AIPromptMaxLen) + `"}`},
		{name: "prompt 8001", js: `{"prompt":"` + repeatStr("p", AIPromptMaxLen+1) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/prompt"},
		{name: "empty prompt", js: `{"prompt":""}`, code: CodeProtocolInvalidPayload, field: "/payload/prompt"},
		{name: "blank prompt", js: `{"prompt":" \u200b\n "}`, code: CodeProtocolInvalidPayload, field: "/payload/prompt"},
		{name: "multi-line prompt", js: `{"prompt":"a\nb"}`},
		{name: "request id not a uuid", js: `{"requestId":"abc","prompt":"x"}`, code: CodeProtocolInvalidPayload, field: "/payload/requestId"},
		{name: "unknown capability", js: `{"prompt":"x","capability":"image"}`, code: CodeProtocolInvalidPayload, field: "/payload/capability"},
		{name: "provider 64", js: `{"prompt":"x","providerId":"` + repeatStr("p", 64) + `"}`},
		{name: "provider 65", js: `{"prompt":"x","providerId":"` + repeatStr("p", 65) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/providerId"},
		{name: "provider with a space", js: `{"prompt":"x","providerId":"my provider"}`, code: CodeProtocolInvalidPayload, field: "/payload/providerId"},
		{name: "model 128", js: `{"prompt":"x","model":"` + repeatStr("m", 128) + `"}`},
		{name: "model 129", js: `{"prompt":"x","model":"` + repeatStr("m", 129) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/model"},
		{name: "model with a control", js: `{"prompt":"x","model":"a\u0000b"}`, code: CodeProtocolInvalidPayload, field: "/payload/model"},
		{name: "20 excerpt lines", js: `{"prompt":"x","excerpt":` + t03Excerpt(20) + `}`},
		{name: "21 excerpt lines", js: `{"prompt":"x","excerpt":` + t03Excerpt(21) + `}`, code: CodeProtocolInvalidPayload, field: "/payload/excerpt"},
		{name: "excerpt peer id", js: `{"prompt":"x","excerpt":[{"peerId":"Alice","text":"hi","at":1}]}`, code: CodeProtocolInvalidPayload, field: "/payload/excerpt/0/peerId"},
		{name: "excerpt line 2000", js: `{"prompt":"x","excerpt":[{"peerId":"` + t03ID(1) + `","text":"` + repeatStr("l", 2000) + `","at":1}]}`},
		{name: "excerpt line 2001", js: `{"prompt":"x","excerpt":[{"peerId":"` + t03ID(1) + `","text":"` + repeatStr("l", 2001) + `","at":1}]}`, code: CodeProtocolInvalidPayload, field: "/payload/excerpt/0/text"},
		{name: "excerpt at negative", js: `{"prompt":"x","excerpt":[{"peerId":"` + t03ID(1) + `","text":"a","at":-1}]}`, code: CodeProtocolInvalidPayload, field: "/payload/excerpt/0/at"},
		{name: "excerpt 16 KiB", js: `{"prompt":"x","excerpt":[` + t03ExcerptBytes(8, 2000) + `]}`},
		{name: "excerpt over 16 KiB", js: `{"prompt":"x","excerpt":[` + t03ExcerptBytes(9, 2000) + `]}`, code: CodeProtocolInvalidPayload, field: "/payload/excerpt"},
		{name: "temperature 0", js: `{"prompt":"x","params":{"temperature":0}}`},
		{name: "temperature 2", js: `{"prompt":"x","params":{"temperature":2}}`},
		{name: "temperature 2.1", js: `{"prompt":"x","params":{"temperature":2.1}}`, code: CodeProtocolInvalidPayload, field: "/payload/params/temperature"},
		{name: "temperature negative", js: `{"prompt":"x","params":{"temperature":-0.1}}`, code: CodeProtocolInvalidPayload, field: "/payload/params/temperature"},
		{name: "maxTokens 8192", js: `{"prompt":"x","params":{"maxTokens":8192}}`},
		{name: "maxTokens 8193", js: `{"prompt":"x","params":{"maxTokens":8193}}`, code: CodeProtocolInvalidPayload, field: "/payload/params/maxTokens"},
		{name: "maxTokens 0", js: `{"prompt":"x","params":{"maxTokens":0}}`, code: CodeProtocolInvalidPayload, field: "/payload/params/maxTokens"},
	}, (*AIRequest).Validate)

	t.Run("configured excerpt limit", func(t *testing.T) {
		mk := func() *AIRequest {
			var r AIRequest
			_ = json.Unmarshal([]byte(`{"prompt":"x","excerpt":`+t03Excerpt(5)+`}`), &r)
			return &r
		}
		t03Expect(t, mk().ValidateMax(NewValidator(), 5), "", "")
		t03Expect(t, mk().ValidateMax(NewValidator(), 4), CodeProtocolInvalidPayload, "/payload/excerpt")
		t03Expect(t, mk().ValidateMax(NewValidator(), 0), CodeProtocolInvalidPayload, "/payload/excerpt")
	})
	t.Run("excerpt line count is checked before the lines", func(t *testing.T) {
		r := AIRequest{Prompt: "x"}
		for i := 0; i < 1000; i++ {
			r.Excerpt = append(r.Excerpt, AIExcerptLine{PeerID: "bad", Text: string([]byte{0xff})})
		}
		t03Expect(t, r.Validate(NewValidator()), CodeProtocolInvalidPayload, "/payload/excerpt")
	})
	t.Run("excerpt text is normalised", func(t *testing.T) {
		r := AIRequest{Prompt: " hi ", Excerpt: []AIExcerptLine{{PeerID: t03ID(1), Text: " a\u202eb ", At: 1}}}
		if err := r.Validate(NewValidator()); err != nil || r.Prompt != "hi" || r.Excerpt[0].Text != "ab" {
			t.Fatalf("%+v %v", r, err)
		}
	})
}

// t03ExcerptBytes builds n excerpt lines of size bytes each.
func t03ExcerptBytes(n, size int) string {
	var l []string
	for i := 0; i < n; i++ {
		l = append(l, fmt.Sprintf(`{"peerId":"%s","text":"%s","at":1}`, t03ID(i+1), repeatStr("a", size)))
	}
	return strings.Join(l, ",")
}

func TestPayloadsAICancel(t *testing.T) {
	t03Run(t, []t03Case{
		{name: "valid", js: `{"requestId":"` + t03ID(1) + `"}`},
		{name: "bad", js: `{"requestId":"x"}`, code: CodeProtocolInvalidPayload, field: "/payload/requestId"},
	}, (*AICancel).Validate)
}

func TestPayloadsTranslateRequest(t *testing.T) {
	t03Run(t, []t03Case{
		{name: "valid", js: `{"text":"Ciao a tutti","targetLanguage":"en"}`},
		{name: "regional code", js: `{"text":"hi","targetLanguage":"pt-BR"}`},
		{name: "script and region", js: `{"text":"hi","targetLanguage":"zh-Hant-TW"}`},
		{name: "1000 code points", js: `{"text":"` + repeatStr("t", 1000) + `","targetLanguage":"en"}`},
		{name: "1001 code points", js: `{"text":"` + repeatStr("t", 1001) + `","targetLanguage":"en"}`, code: CodeProtocolInvalidPayload, field: "/payload/text"},
		{name: "empty text", js: `{"text":"","targetLanguage":"en"}`, code: CodeTranslateEmpty, field: "/payload/text"},
		{name: "blank text", js: `{"text":" \u200b ","targetLanguage":"en"}`, code: CodeTranslateEmpty, field: "/payload/text"},
		{name: "empty language", js: `{"text":"hi","targetLanguage":""}`, code: CodeProtocolInvalidPayload, field: "/payload/targetLanguage"},
		{name: "one-letter language", js: `{"text":"hi","targetLanguage":"e"}`, code: CodeProtocolInvalidPayload, field: "/payload/targetLanguage"},
		{name: "language with a space", js: `{"text":"hi","targetLanguage":"en US"}`, code: CodeProtocolInvalidPayload, field: "/payload/targetLanguage"},
		{name: "language with a slash", js: `{"text":"hi","targetLanguage":"en/../x"}`, code: CodeProtocolInvalidPayload, field: "/payload/targetLanguage"},
		{name: "language too long", js: `{"text":"hi","targetLanguage":"en-` + repeatStr("a", 40) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/targetLanguage"},
	}, (*TranslateRequest).Validate)
	t.Run("configured maxChars", func(t *testing.T) {
		r := TranslateRequest{Text: repeatStr("a", 50), TargetLanguage: "en"}
		t03Expect(t, r.ValidateMax(NewValidator(), 50), "", "")
		t03Expect(t, r.ValidateMax(NewValidator(), 49), CodeProtocolInvalidPayload, "/payload/text")
	})
}

func TestPayloadsTranscribeMimeNormalised(t *testing.T) {
	r := TranscribeRequest{Audio: "QUJD", MimeType: "Audio/WebM;codecs=opus", DurationMs: 5}
	if err := r.Validate(NewValidator()); err != nil || r.MimeType != "audio/webm" {
		t.Fatalf("mimeType=%q err=%v", r.MimeType, err)
	}
}

func TestPayloadsLangCodeMatchesPattern(t *testing.T) {
	re := mustCompilePattern(t, TranslateLangCodePattern)
	for _, s := range []string{"", "e", "en", "eng", "engl", "en-US", "en-us", "zh-Hant-TW", "en-a", "en-abcdefghi", "en-US-x-a-b", "en-US-a1-b2-c3", "1n", "en_US", "en-", "-en", "en--US", "EN", strings.Repeat("a", 36), "fil", "haw-US"} {
		if got, want := IsTranslateLangCode(s), re.MatchString(s) && len(s) <= BCP47TagMaxLen; got != want {
			t.Errorf("%q: IsTranslateLangCode=%v pattern=%v", s, got, want)
		}
	}
}

func TestPayloadsTranscribeRequest(t *testing.T) {
	audio := func(n int) string { return strings.Repeat("QUJD", n/4) } // n characters of valid base64
	t03Run(t, []t03Case{
		{name: "webm", js: `{"audio":"QUJD","mimeType":"audio/webm","durationMs":1500}`},
		{name: "ogg", js: `{"audio":"QUJD","mimeType":"audio/ogg","durationMs":1}`},
		{name: "mp4", js: `{"audio":"QUJD","mimeType":"audio/mp4","durationMs":1}`},
		{name: "mpeg", js: `{"audio":"QUJD","mimeType":"audio/mpeg","durationMs":1}`},
		{name: "wav with language", js: `{"audio":"QUI=","mimeType":"audio/wav","language":"it","durationMs":30000}`},
		{name: "padding with two equals", js: `{"audio":"QQ==","mimeType":"audio/wav","durationMs":10}`},
		{name: "1 MiB of base64", js: `{"audio":"` + audio(TranscribeAudioMaxChars) + `","mimeType":"audio/webm","durationMs":30000}`},
		{name: "over 1 MiB of base64", js: `{"audio":"` + audio(TranscribeAudioMaxChars+4) + `","mimeType":"audio/webm","durationMs":30000}`, code: CodeProtocolTooLarge, field: "/payload/audio"},
		{name: "empty audio", js: `{"audio":"","mimeType":"audio/webm","durationMs":10}`, code: CodeTranscribeBadAudio, field: "/payload/audio"},
		{name: "not base64", js: `{"audio":"QU#D","mimeType":"audio/webm","durationMs":10}`, code: CodeTranscribeBadAudio, field: "/payload/audio"},
		{name: "url-safe alphabet", js: `{"audio":"QU-_","mimeType":"audio/webm","durationMs":10}`, code: CodeTranscribeBadAudio, field: "/payload/audio"},
		{name: "length not a multiple of 4", js: `{"audio":"QUJDR","mimeType":"audio/webm","durationMs":10}`, code: CodeTranscribeBadAudio, field: "/payload/audio"},
		{name: "padding in the middle", js: `{"audio":"QQ==QUJD","mimeType":"audio/webm","durationMs":10}`, code: CodeTranscribeBadAudio, field: "/payload/audio"},
		{name: "three equals", js: `{"audio":"Q===","mimeType":"audio/webm","durationMs":10}`, code: CodeTranscribeBadAudio, field: "/payload/audio"},
		{name: "whitespace", js: `{"audio":"QUJD\n","mimeType":"audio/webm","durationMs":10}`, code: CodeTranscribeBadAudio, field: "/payload/audio"},
		{name: "unsupported type", js: `{"audio":"QUJD","mimeType":"audio/flac","durationMs":10}`, code: CodeTranscribeBadAudio, field: "/payload/mimeType"},
		{name: "x-wav", js: `{"audio":"QUJD","mimeType":"audio/x-wav","durationMs":10}`},
		{name: "type with parameters", js: `{"audio":"QUJD","mimeType":"audio/webm;codecs=opus","durationMs":10}`},
		{name: "mixed case and parameters", js: `{"audio":"QUJD","mimeType":"Audio/OGG; codecs=\"opus\"","durationMs":10}`},
		{name: "unsupported type with parameters", js: `{"audio":"QUJD","mimeType":"audio/flac;codecs=flac","durationMs":10}`, code: CodeTranscribeBadAudio, field: "/payload/mimeType"},
		{name: "malformed parameters", js: `{"audio":"QUJD","mimeType":"audio/webm;codecs","durationMs":10}`, code: CodeTranscribeBadAudio, field: "/payload/mimeType"},
		{name: "empty type", js: `{"audio":"QUJD","mimeType":"","durationMs":10}`, code: CodeTranscribeBadAudio, field: "/payload/mimeType"},
		{name: "type too long", js: `{"audio":"QUJD","mimeType":"audio/webm;codecs=` + repeatStr("a", 200) + `","durationMs":10}`, code: CodeTranscribeBadAudio, field: "/payload/mimeType"},
		{name: "video type", js: `{"audio":"QUJD","mimeType":"video/webm","durationMs":10}`, code: CodeTranscribeBadAudio, field: "/payload/mimeType"},
		{name: "bad language", js: `{"audio":"QUJD","mimeType":"audio/webm","language":"it_IT","durationMs":10}`, code: CodeProtocolInvalidPayload, field: "/payload/language"},
		{name: "duration over", js: `{"audio":"QUJD","mimeType":"audio/webm","durationMs":30001}`, code: CodeProtocolInvalidPayload, field: "/payload/durationMs"},
		{name: "duration negative", js: `{"audio":"QUJD","mimeType":"audio/webm","durationMs":-1}`, code: CodeProtocolInvalidPayload, field: "/payload/durationMs"},
	}, (*TranscribeRequest).Validate)
}

// TestPayloadsLimitsMatchSpec pins every exported limit to the literal of the
// spec (02 sections 1.5, 5.10-5.17, 7.2), so that a limit cannot drift together
// with the tests that are written in terms of its constant.
func TestPayloadsLimitsMatchSpec(t *testing.T) {
	for name, c := range map[string][2]int64{
		"WbObjectMaxBytes":           {WbObjectMaxBytes, 524288},
		"WbUpsertEnvelopeMaxBytes":   {WbUpsertEnvelopeMaxBytes, 640 * 1024},
		"WbSnapshotPartMaxBytes":     {WbSnapshotPartMaxBytes, 1 << 20},
		"WbObjectsMax":               {WbObjectsMax, 5000},
		"WbRoomMaxBytes":             {WbRoomMaxBytes, 16 << 20},
		"WbObjectDepthMax":           {WbObjectDepthMax, 16},
		"WbObjectItemsMax":           {WbObjectItemsMax, 10000},
		"WbTextMaxLen":               {WbTextMaxLen, 10000},
		"WbAuthorNameMaxLen":         {WbAuthorNameMaxLen, 40},
		"WbCoordinateMax":            {WbCoordinateMax, 100000},
		"AnnotateShapesMax":          {AnnotateShapesMax, 500},
		"AnnotateTextsMax":           {AnnotateTextsMax, 200},
		"AnnotateShapePointsMax":     {AnnotateShapePointsMax, 2048},
		"AnnotateStrokePointsMax":    {AnnotateStrokePointsMax, 128},
		"AnnotateTextMaxLen":         {AnnotateTextMaxLen, 1000},
		"FileNameMaxLen":             {FileNameMaxLen, 255},
		"FileMimeMaxLen":             {FileMimeMaxLen, 127},
		"FileBytesMaxDefault":        {FileBytesMaxDefault, 2 << 30},
		"GeoAccuracyMaxMeters":       {GeoAccuracyMaxMeters, 100000},
		"PollsPerRoomMax":            {PollsPerRoomMax, 20},
		"PollQuestionMaxLen":         {PollQuestionMaxLen, 300},
		"PollOptionsMin":             {PollOptionsMin, 2},
		"PollOptionsMax":             {PollOptionsMax, 10},
		"PollOptionMaxLen":           {PollOptionMaxLen, 120},
		"PollRawOptionsMax":          {PollRawOptionsMax, 20},
		"PollVoterNameMaxLen":        {PollVoterNameMaxLen, 60},
		"BreakoutRoomsMax":           {BreakoutRoomsMax, 20},
		"BreakoutRoomNameMaxLen":     {BreakoutRoomNameMaxLen, 40},
		"BreakoutDurationMaxMinutes": {BreakoutDurationMaxMinutes, 240},
		"BreakoutMessageMaxLen":      {BreakoutMessageMaxLen, 300},
		"AIPromptMaxLen":             {AIPromptMaxLen, 8000},
		"AIExcerptLineMaxLen":        {AIExcerptLineMaxLen, 2000},
		"AIExcerptLinesMaxDefault":   {AIExcerptLinesMaxDefault, 20},
		"AIExcerptMaxBytes":          {AIExcerptMaxBytes, 16 * 1024},
		"AIProviderIDMaxLen":         {AIProviderIDMaxLen, 64},
		"AIModelMaxLen":              {AIModelMaxLen, 128},
		"AITokensMax":                {AITokensMax, 8192},
		"TranslateCharsMaxDefault":   {TranslateCharsMaxDefault, 1000},
		"TranscribeAudioMaxChars":    {TranscribeAudioMaxChars, 1 << 20},
		"TranscribeDurationMaxMs":    {TranscribeDurationMaxMs, 30000},
		"DCFrameMaxBytes":            {DCFrameMaxBytes, 64 * 1024},
		"DCFragCountMax":             {DCFragCountMax, 1024},
		"DCFragReassembledMaxBytes":  {DCFragReassembledMaxBytes, 4 << 20},
		"ChatTextMaxLen":             {ChatTextMaxLen, 4000},
		"ChatEmojiMaxLen":            {ChatEmojiMaxLen, 16},
		"SpeechTextMaxLen":           {SpeechTextMaxLen, 1000},
		"DCChunkMinBytes":            {DCChunkMinBytes, 16360},
		"DCChunkMaxBytes":            {DCChunkMaxBytes, 65512},
	} {
		if c[0] != c[1] {
			t.Errorf("%s = %d, spec says %d", name, c[0], c[1])
		}
	}
	if got, want := strings.Join(WbReservedKeys, ","), "wbId,wbAuthor,wbAuthorId,authorId,authorName,version"; got != want {
		t.Errorf("WbReservedKeys = %s, want %s", got, want)
	}
	if got, want := strings.Join(WbObjectTypes, ","), "rect,circle,ellipse,triangle,line,polyline,polygon,path,i-text,textbox,text,image,group,activeSelection"; got != want {
		t.Errorf("WbObjectTypes = %s, want %s", got, want)
	}
	if got, want := fmt.Sprint(AnnotateFontSizes, AnnotateRotations), "[12 16 20 24 32] [-45 -30 -15 0 15 30 45]"; got != want {
		t.Errorf("annotation sets = %s, want %s", got, want)
	}
	if got, want := strings.Join(TranscribeMimeTypes, ","), "audio/webm,audio/ogg,audio/mp4,audio/mpeg,audio/wav,audio/x-wav"; got != want {
		t.Errorf("TranscribeMimeTypes = %s, want %s", got, want)
	}
}
