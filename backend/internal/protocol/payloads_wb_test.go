package protocol

import (
	"encoding/base64"
	"encoding/json"
	"runtime"
	"strings"
	"testing"
	"time"
)

// t03PNG is a data URL whose payload starts with the PNG magic number.
func t03DataURL(mime string, magic []byte, padTo int) string {
	b := make([]byte, padTo)
	copy(b, magic)
	return "data:image/" + mime + ";base64," + base64.StdEncoding.EncodeToString(b)
}

var (
	t03PNGURL  = t03DataURL("png", []byte("\x89PNG\r\n\x1a\n"), 24)
	t03JPEGURL = t03DataURL("jpeg", []byte{0xFF, 0xD8, 0xFF}, 24)
	t03GIFURL  = t03DataURL("gif", []byte("GIF89a"), 24)
	t03WebPURL = t03DataURL("webp", []byte("RIFF\x00\x00\x00\x00WEBP"), 24)
)

// t03Deep builds a rect whose property "d" nests m objects: the depth of the whole value is 1+m.
func t03Deep(m int) string {
	return `{"type":"rect","d":` + t03Repeat(`{"d":`, m-1) + `{}` + t03Repeat(`}`, m-1) + `}`
}

func t03WbUpsert(object string) string {
	return `{"objectId":"obj:1","object":` + object + `}`
}

func TestPayloadsWbObjectUpsert(t *testing.T) {
	longText := t03Repeat("a", WbMaxTextCodePoints+1)
	cases := []t03Case{
		{name: "rect", js: t03WbUpsert(`{"type":"rect","left":1,"top":2,"width":10,"height":10}`)},
		{name: "every type", js: t03WbUpsert(`{"type":"group","objects":[{"type":"rect"},{"type":"circle"},{"type":"ellipse"},{"type":"triangle"},{"type":"line"},{"type":"polyline"},{"type":"polygon"},{"type":"path"},{"type":"i-text","text":"x"},{"type":"textbox","text":"x"},{"type":"text","text":"x"},{"type":"image","src":"https://example.com/a.png"},{"type":"activeSelection","objects":[]}]}`)},
		{name: "objectId is a grammar", js: `{"objectId":"bad id","object":{"type":"rect"}}`, code: CodeProtocolInvalidPayload, field: "/payload/objectId"},
		{name: "object missing", js: `{"objectId":"obj:1"}`, code: CodeProtocolInvalidPayload, field: "/payload/object"},
		{name: "object null", js: `{"objectId":"obj:1","object":null}`, code: CodeProtocolInvalidPayload, field: "/payload/object"},
		{name: "object is an array", js: t03WbUpsert(`[{"type":"rect"}]`), code: CodeProtocolInvalidPayload, field: "/payload/object"},
		{name: "object is a string", js: t03WbUpsert(`"rect"`), code: CodeProtocolInvalidPayload, field: "/payload/object"},
		{name: "type missing", js: t03WbUpsert(`{"left":1}`), code: CodeProtocolInvalidPayload, field: "/payload/object/type"},
		{name: "type unknown", js: t03WbUpsert(`{"type":"video"}`), code: CodeProtocolInvalidPayload, field: "/payload/object/type"},
		{name: "type not a string", js: t03WbUpsert(`{"type":5}`), code: CodeProtocolInvalidPayload, field: "/payload/object/type"},
		{name: "child type unknown", js: t03WbUpsert(`{"type":"group","objects":[{"type":"rect"},{"type":"svg"}]}`), code: CodeProtocolInvalidPayload, field: "/payload/object/objects/1/type"},
		{name: "child is not an object", js: t03WbUpsert(`{"type":"group","objects":[3]}`), code: CodeProtocolInvalidPayload, field: "/payload/object/objects/0"},
		{name: "objects is not an array", js: t03WbUpsert(`{"type":"group","objects":{}}`), code: CodeProtocolInvalidPayload, field: "/payload/object/objects"},
		{name: "src https", js: t03WbUpsert(`{"type":"image","src":"https://example.com/a.png"}`)},
		{name: "src png data url", js: t03WbUpsert(`{"type":"image","src":"` + t03PNGURL + `"}`)},
		{name: "src jpeg data url", js: t03WbUpsert(`{"type":"image","src":"` + t03JPEGURL + `"}`)},
		{name: "src gif data url", js: t03WbUpsert(`{"type":"image","src":"` + t03GIFURL + `"}`)},
		{name: "src webp data url", js: t03WbUpsert(`{"type":"image","src":"` + t03WebPURL + `"}`)},
		{name: "src svg data url", js: t03WbUpsert(`{"type":"image","src":"data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="}`), code: CodeProtocolInvalidPayload, field: "/payload/object/src"},
		{name: "src svg uppercase", js: t03WbUpsert(`{"type":"image","src":"data:image/SVG+XML;base64,PHN2Zz48L3N2Zz4="}`), code: CodeProtocolInvalidPayload, field: "/payload/object/src"},
		{name: "src data url with the wrong magic", js: t03WbUpsert(`{"type":"image","src":"` + t03DataURL("png", []byte("GIF89a"), 24) + `"}`), code: CodeProtocolInvalidPayload, field: "/payload/object/src"},
		{name: "src data url not base64", js: t03WbUpsert(`{"type":"image","src":"data:image/png;base64,@@@@@@@@@@@@@@@@@@@@"}`), code: CodeProtocolInvalidPayload, field: "/payload/object/src"},
		{name: "src data url too short for a header", js: t03WbUpsert(`{"type":"image","src":"data:image/png;base64,iVBO"}`), code: CodeProtocolInvalidPayload, field: "/payload/object/src"},
		{name: "src http", js: t03WbUpsert(`{"type":"image","src":"http://example.com/a.png"}`), code: CodeProtocolInvalidPayload, field: "/payload/object/src"},
		{name: "src javascript", js: t03WbUpsert(`{"type":"image","src":"javascript:alert(1)"}`), code: CodeProtocolInvalidPayload, field: "/payload/object/src"},
		{name: "src localhost", js: t03WbUpsert(`{"type":"image","src":"https://localhost/a.png"}`), code: CodeProtocolInvalidPayload, field: "/payload/object/src"},
		{name: "src private ipv4", js: t03WbUpsert(`{"type":"image","src":"https://192.168.1.10/a.png"}`), code: CodeProtocolInvalidPayload, field: "/payload/object/src"},
		{name: "src loopback ipv4", js: t03WbUpsert(`{"type":"image","src":"https://127.0.0.1/a.png"}`), code: CodeProtocolInvalidPayload, field: "/payload/object/src"},
		{name: "src link-local", js: t03WbUpsert(`{"type":"image","src":"https://169.254.169.254/latest"}`), code: CodeProtocolInvalidPayload, field: "/payload/object/src"},
		{name: "src ipv4-mapped ipv6", js: t03WbUpsert(`{"type":"image","src":"https://[::ffff:127.0.0.1]/a.png"}`), code: CodeProtocolInvalidPayload, field: "/payload/object/src"},
		{name: "src not a string", js: t03WbUpsert(`{"type":"image","src":{"u":1}}`), code: CodeProtocolInvalidPayload, field: "/payload/object/src"},
		{name: "src nested in a group child", js: t03WbUpsert(`{"type":"group","objects":[{"type":"image","src":"https://10.0.0.1/x.png"}]}`), code: CodeProtocolInvalidPayload, field: "/payload/object/objects/0/src"},
		{name: "src in a nested property", js: t03WbUpsert(`{"type":"rect","fill":{"type":"pattern","src":"javascript:x"}}`), code: CodeProtocolInvalidPayload, field: "/payload/object/fill/src"},
		{name: "text", js: t03WbUpsert(`{"type":"i-text","text":"hello\nworld"}`)},
		{name: "text at the limit", js: t03WbUpsert(`{"type":"text","text":"` + t03Repeat("a", WbMaxTextCodePoints) + `"}`)},
		{name: "text over the limit", js: t03WbUpsert(`{"type":"text","text":"` + longText + `"}`), code: CodeProtocolInvalidPayload, field: "/payload/object/text"},
		{name: "text not a string", js: t03WbUpsert(`{"type":"text","text":7}`), code: CodeProtocolInvalidPayload, field: "/payload/object/text"},
		{name: "other string over the limit", js: t03WbUpsert(`{"type":"rect","fontFamily":"` + longText + `"}`), code: CodeProtocolInvalidPayload, field: "/payload/object/fontFamily"},
		{name: "other string inside an array", js: t03WbUpsert(`{"type":"rect","tags":["a","` + longText + `"]}`), code: CodeProtocolInvalidPayload, field: "/payload/object/tags/1"},
		{name: "depth 16", js: t03WbUpsert(t03Deep(15))},
		{name: "depth 17", js: t03WbUpsert(t03Deep(16)), code: CodeProtocolInvalidPayload, field: "/payload/object"},
		{name: "path commands at the limit", js: t03WbUpsert(`{"type":"path","path":[` + t03Repeat(`["L",1,2],`, WbMaxObjectItems-1) + `["L",1,2]]}`)},
		{name: "path commands over the limit", js: t03WbUpsert(`{"type":"path","path":[` + t03Repeat(`["L",1,2],`, WbMaxObjectItems) + `["L",1,2]]}`), code: CodeProtocolInvalidPayload, field: "/payload/object/path"},
		{name: "points over the limit", js: t03WbUpsert(`{"type":"polyline","points":[` + t03Repeat(`{"x":1,"y":2},`, WbMaxObjectItems) + `{"x":1,"y":2}]}`), code: CodeProtocolInvalidPayload, field: "/payload/object/points"},
		{name: "items are summed over the object", js: t03WbUpsert(`{"type":"group","objects":[{"type":"path","path":[` + t03Repeat(`["L",1,2],`, 5000) + `["L",1,2]]},{"type":"polyline","points":[` + t03Repeat(`{"x":1,"y":2},`, 5000) + `{"x":1,"y":2}]}]}`), code: CodeProtocolInvalidPayload, field: "/payload/object/objects/1/points"},
		{name: "sealed", js: t03WbUpsert(t03Sealed)},
		{name: "sealed with a foreign cipher", js: t03WbUpsert(`{"enc":"A128GCM","iv":"AAAAAAAAAAAAAAAA","ct":"AAAAAAAAAAAAAAAAAAAAAA"}`), code: CodeProtocolInvalidPayload, field: "/payload/object"},
		{name: "sealed with a short iv", js: t03WbUpsert(`{"enc":"A256GCM","iv":"AAAA","ct":"AAAAAAAAAAAAAAAAAAAAAA"}`), code: CodeProtocolInvalidPayload, field: "/payload/object"},
		{name: "sealed with extra members", js: t03WbUpsert(`{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"AAAAAAAAAAAAAAAAAAAAAA","type":"rect"}`), code: CodeProtocolInvalidPayload, field: "/payload/object"},
		{name: "sealed skips the plaintext rules", js: t03WbUpsert(`{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"` + t03Repeat("A", 4096) + `"}`)},
		{name: "sealed at the size limit", js: t03WbUpsert(`{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"` + t03Repeat("A", WbMaxObjectBytes-len(`{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":""}`)) + `"}`)},
		{name: "sealed over the size limit", js: t03WbUpsert(`{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"` + t03Repeat("A", WbMaxObjectBytes) + `"}`), code: CodeWBTooLarge, field: "/payload/object"},
		{name: "plaintext over the size limit", js: t03WbUpsert(`{"type":"rect","pad":"` + t03Repeat("a", WbMaxObjectBytes) + `"}`), code: CodeWBTooLarge, field: "/payload/object"},
	}
	t03Run(t, cases, (*WbObjectUpsert).Validate)
}

func TestPayloadsWbObjectSanitised(t *testing.T) {
	var p WbObjectUpsert
	in := `{"objectId":"obj:1","object":{"type":"i-text","text":"e\u0301\u202evil","left":1.50,"wbId":"x","wbAuthor":"a","wbAuthorId":"b","authorId":"c","authorName":"d","version":"5.3.0","objects":[],"nested":{"version":"1","authorId":"z","big":12345678901234.5678}}}`
	if err := json.Unmarshal([]byte(in), &p); err != nil {
		t.Fatal(err)
	}
	if err := p.Validate(NewValidator()); err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	dec := json.NewDecoder(strings.NewReader(string(p.Object)))
	dec.UseNumber()
	if err := dec.Decode(&got); err != nil {
		t.Fatal(err)
	}
	for _, k := range WbReservedKeys {
		if _, ok := got[k]; ok {
			t.Errorf("reserved key %q survived at the top level", k)
		}
	}
	nested := got["nested"].(map[string]any)
	for _, k := range WbReservedKeys {
		if _, ok := nested[k]; ok {
			t.Errorf("reserved key %q survived in a nested object", k)
		}
	}
	if got["text"] != "évil" { // NFC, U+202E removed
		t.Errorf("text = %q, want normalised", got["text"])
	}
	if n := got["left"].(json.Number).String(); n != "1.50" {
		t.Errorf("number rewritten: %q", n)
	}
	if n := nested["big"].(json.Number).String(); n != "12345678901234.5678" {
		t.Errorf("big number rewritten: %q", n)
	}
}

func TestPayloadsWbObjectUntouchedWhenClean(t *testing.T) {
	obj := `{"type":"rect",  "left": 1, "zeta":1,"alpha":2}`
	p := WbObjectUpsert{ObjectID: "o", Object: json.RawMessage(obj)}
	if err := p.Validate(NewValidator()); err != nil {
		t.Fatal(err)
	}
	if string(p.Object) != obj {
		t.Errorf("clean object was rewritten: %s", p.Object)
	}
}

func TestPayloadsWbObjectDuplicateKeys(t *testing.T) {
	// The last duplicate wins in Go and in JSON.parse; the check must see the value that wins.
	p := WbObjectUpsert{ObjectID: "o", Object: json.RawMessage(`{"type":"image","src":"https://example.com/a.png","src":"javascript:x"}`)}
	err := p.Validate(NewValidator())
	t03Expect(t, err, CodeProtocolInvalidPayload, "/payload/object/src")
}

func TestPayloadsWbObjectPathological(t *testing.T) {
	huge := t03Repeat("[", 400_000)
	cases := map[string]string{
		"deeply nested arrays":    `{"type":"rect","d":` + huge + `}`,
		"nesting just over limit": t03Deep(16),
		"token flood":             `{"type":"rect","d":[` + t03Repeat("1,", WbMaxObjectBytes/2-100) + `1]}`,
		"key flood":               `{"type":"rect",` + t03Repeat(`"k":1,`, 70_000) + `"z":1}`,
		"unterminated string":     `{"type":"rect","d":"` + t03Repeat("a", 400_000),
		"object of empty objects": `{"type":"group","objects":[` + t03Repeat(`{},`, 120_000) + `{}]}`,
	}
	for name, obj := range cases {
		t.Run(name, func(t *testing.T) {
			raw := json.RawMessage(obj)
			if len(raw) > WbMaxObjectBytes {
				raw = raw[:WbMaxObjectBytes]
			}
			p := WbObjectUpsert{ObjectID: "o", Object: raw}
			var before, after runtime.MemStats
			runtime.GC()
			runtime.ReadMemStats(&before)
			start := time.Now()
			err := p.Validate(NewValidator())
			elapsed := time.Since(start)
			runtime.ReadMemStats(&after)
			if err == nil {
				t.Fatal("pathological object accepted")
			}
			if CodeOf(err) != CodeProtocolInvalidPayload {
				t.Errorf("code = %s", CodeOf(err))
			}
			if alloc := after.TotalAlloc - before.TotalAlloc; alloc > 256<<10 {
				t.Errorf("rejected after allocating %d bytes: work done before the limit check", alloc)
			}
			if elapsed > 2*time.Second {
				t.Errorf("took %v", elapsed)
			}
		})
	}
}

func TestPayloadsWbObjectRemove(t *testing.T) {
	t03Run(t, []t03Case{
		{name: "valid", js: `{"objectId":"abc:1.2_3-4"}`},
		{name: "empty", js: `{"objectId":""}`, code: CodeProtocolInvalidPayload, field: "/payload/objectId"},
		{name: "slash", js: `{"objectId":"a/b"}`, code: CodeProtocolInvalidPayload, field: "/payload/objectId"},
		{name: "201 chars", js: `{"objectId":"` + t03Repeat("a", 201) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/objectId"},
	}, (*WbObjectRemove).Validate)
}

func TestPayloadsWbPointer(t *testing.T) {
	t03Run(t, []t03Case{
		{name: "valid", js: `{"x":10.5,"y":-3,"active":true}`},
		{name: "at the limit", js: `{"x":100000,"y":-100000,"active":false}`},
		{name: "x over", js: `{"x":100000.5,"y":0,"active":true}`, code: CodeProtocolInvalidPayload, field: "/payload/x"},
		{name: "y under", js: `{"x":0,"y":-100001,"active":true}`, code: CodeProtocolInvalidPayload, field: "/payload/y"},
	}, (*WbPointer).Validate)
}

func TestPayloadsWbAction(t *testing.T) {
	t03Run(t, []t03Case{
		{name: "bgcolor", js: `{"action":"bgcolor","color":"#a1B2c3"}`},
		{name: "bgcolor without color", js: `{"action":"bgcolor"}`, code: CodeProtocolInvalidPayload, field: "/payload/color"},
		{name: "bgcolor bad color", js: `{"action":"bgcolor","color":"red"}`, code: CodeProtocolInvalidPayload, field: "/payload/color"},
		{name: "bgcolor short color", js: `{"action":"bgcolor","color":"#fff"}`, code: CodeProtocolInvalidPayload, field: "/payload/color"},
		{name: "undo", js: `{"action":"undo"}`},
		{name: "redo", js: `{"action":"redo"}`},
		{name: "clear", js: `{"action":"clear"}`},
		{name: "open", js: `{"action":"open"}`},
		{name: "close", js: `{"action":"close"}`},
		{name: "lock", js: `{"action":"lock"}`},
		{name: "unlock", js: `{"action":"unlock"}`},
		{name: "participant_names", js: `{"action":"participant_names","enabled":false}`},
		{name: "participant_names without enabled", js: `{"action":"participant_names"}`, code: CodeProtocolInvalidPayload, field: "/payload/enabled"},
		{name: "unknown action", js: `{"action":"explode"}`, code: CodeProtocolInvalidPayload, field: "/payload/action"},
		{name: "empty action", js: `{}`, code: CodeProtocolInvalidPayload, field: "/payload/action"},
	}, (*WbAction).Validate)

	var a WbAction
	if err := json.Unmarshal([]byte(`{"action":"undo","color":"#ffffff","enabled":true,"version":99}`), &a); err != nil {
		t.Fatal(err)
	}
	if err := a.Validate(NewValidator()); err != nil {
		t.Fatal(err)
	}
	if a.Version != 0 || a.Color != "" || a.Enabled != nil {
		t.Errorf("server-set or inapplicable fields not cleared: %+v", a)
	}
}

func TestPayloadsWbSnapshotGet(t *testing.T) {
	if err := (WbSnapshotGet{}).Validate(NewValidator()); err != nil {
		t.Fatal(err)
	}
}

func TestPayloadsWbSnapshot(t *testing.T) {
	obj := func(n int) string {
		return `{"objectId":"o` + string(rune('a'+n)) + `","object":{"type":"rect"},"version":3,"authorId":"` + t03ID(1) + `","authorName":"Ada"}`
	}
	meta := `"meta":{"version":3,"objectCount":2,"bgColor":"#ffffff","locked":false,"participantNames":true,"open":true}`
	big := func(n, size int) string {
		return `{"objectId":"o` + string(rune('a'+n)) + `","object":"` + t03Repeat("a", size) + `","version":3,"authorId":"` + t03ID(1) + `","authorName":"Ada"}`
	}
	cases := []t03Case{
		{name: "part 1 of 1", js: `{"snapshotId":"s1","version":3,"part":1,"parts":1,` + meta + `,"objects":[` + obj(0) + `,` + obj(1) + `]}`},
		{name: "part 2 of 2 without meta", js: `{"snapshotId":"s1","version":3,"part":2,"parts":2,"objects":[` + obj(0) + `]}`},
		{name: "empty board", js: `{"snapshotId":"s1","version":0,"part":1,"parts":1,"meta":{"version":0,"objectCount":0,"locked":false,"participantNames":false,"open":false},"objects":[]}`},
		{name: "part 1 without meta", js: `{"snapshotId":"s1","version":3,"part":1,"parts":1,"objects":[]}`, code: CodeProtocolInvalidPayload, field: "/payload/meta"},
		{name: "part 2 with meta", js: `{"snapshotId":"s1","version":3,"part":2,"parts":2,` + meta + `,"objects":[]}`, code: CodeProtocolInvalidPayload, field: "/payload/meta"},
		{name: "part above parts", js: `{"snapshotId":"s1","version":3,"part":3,"parts":2,"objects":[]}`, code: CodeProtocolInvalidPayload, field: "/payload/part"},
		{name: "part zero", js: `{"snapshotId":"s1","version":3,"part":0,"parts":2,"objects":[]}`, code: CodeProtocolInvalidPayload, field: "/payload/part"},
		{name: "parts zero", js: `{"snapshotId":"s1","version":3,"part":1,"parts":0,"objects":[]}`, code: CodeProtocolInvalidPayload, field: "/payload/parts"},
		{name: "bad snapshot id", js: `{"snapshotId":"","version":3,"part":2,"parts":2,"objects":[]}`, code: CodeProtocolInvalidPayload, field: "/payload/snapshotId"},
		{name: "bad bgColor", js: `{"snapshotId":"s1","version":3,"part":1,"parts":1,"meta":{"version":1,"objectCount":0,"bgColor":"blue","locked":false,"participantNames":false,"open":false},"objects":[]}`, code: CodeProtocolInvalidPayload, field: "/payload/meta/bgColor"},
		{name: "objectCount over the quota", js: `{"snapshotId":"s1","version":3,"part":1,"parts":1,"meta":{"version":1,"objectCount":5001,"locked":false,"participantNames":false,"open":false},"objects":[]}`, code: CodeProtocolInvalidPayload, field: "/payload/meta/objectCount"},
		{name: "bad authorId", js: `{"snapshotId":"s1","version":3,"part":2,"parts":2,"objects":[{"objectId":"o","object":{"type":"rect"},"version":1,"authorId":"x","authorName":"Ada"}]}`, code: CodeProtocolInvalidPayload, field: "/payload/objects/0/authorId"},
		{name: "authorName over 40", js: `{"snapshotId":"s1","version":3,"part":2,"parts":2,"objects":[{"objectId":"o","object":{"type":"rect"},"version":1,"authorId":"` + t03ID(1) + `","authorName":"` + t03Repeat("n", 41) + `"}]}`, code: CodeProtocolInvalidPayload, field: "/payload/objects/0/authorName"},
		{name: "object over 512 KiB", js: `{"snapshotId":"s1","version":3,"part":2,"parts":2,"objects":[` + big(0, WbMaxObjectBytes) + `]}`, code: CodeWBTooLarge, field: "/payload/objects/0/object"},
		{name: "part just under 1 MiB", js: `{"snapshotId":"s1","version":3,"part":2,"parts":2,"objects":[` + big(0, 500_000) + `,` + big(1, 500_000) + `,` + big(2, 40_000) + `]}`},
		{name: "part over 1 MiB", js: `{"snapshotId":"s1","version":3,"part":2,"parts":2,"objects":[` + big(0, 500_000) + `,` + big(1, 500_000) + `,` + big(2, 60_000) + `]}`, code: CodeWBTooLarge, field: "/payload/objects/2/object"},
	}
	t03Run(t, cases, (*WbSnapshot).Validate)
}

func TestPayloadsWbBenchmarkInputsAreValid(t *testing.T) {
	// The benchmark below must measure the accepted path, not an early rejection.
	for name, js := range t03BenchObjects() {
		p := WbObjectUpsert{ObjectID: "o", Object: json.RawMessage(js)}
		if err := p.Validate(NewValidator()); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func t03BenchObjects() map[string]string {
	return map[string]string{
		"small":      `{"type":"rect","left":10,"top":20,"width":100,"height":50,"fill":"#ff0000","stroke":"#000000"}`,
		"path 10k":   `{"type":"path","path":[` + t03Repeat(`["L",123.456,789.012],`, WbMaxObjectItems-1) + `["L",1,2]]}`,
		"image 256K": `{"type":"image","src":"` + t03DataURL("png", []byte("\x89PNG\r\n\x1a\n"), 190_000) + `"}`,
		"dirty text": `{"type":"i-text","text":"e\u0301 hello","wbId":"x","version":"5"}`,
	}
}

func BenchmarkPayloadsWbObjectUpsert(b *testing.B) {
	for name, js := range t03BenchObjects() {
		raw := json.RawMessage(js)
		b.Run(name, func(b *testing.B) {
			b.SetBytes(int64(len(raw)))
			b.ReportAllocs()
			for b.Loop() {
				p := WbObjectUpsert{ObjectID: "o", Object: raw}
				if err := p.Validate(NewValidator()); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func BenchmarkPayloadsWbObjectUpsertRejected(b *testing.B) {
	for name, js := range map[string]string{
		"too deep":    t03Deep(16),
		"token flood": `{"type":"rect","d":[` + t03Repeat("1,", 200_000) + `1]}`,
		"huge sealed": `{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"` + t03Repeat("A", WbMaxObjectBytes) + `"}`,
	} {
		raw := json.RawMessage(js)
		b.Run(name, func(b *testing.B) {
			b.SetBytes(int64(len(raw)))
			b.ReportAllocs()
			for b.Loop() {
				p := WbObjectUpsert{ObjectID: "o", Object: raw}
				if err := p.Validate(NewValidator()); err == nil {
					b.Fatal("accepted")
				}
			}
		})
	}
}

func TestPayloadsWbObjectURLs(t *testing.T) {
	obj := func(rest string) string { return t03WbUpsert(`{"type":"rect",` + rest + `}`) }
	bad := func(name, rest, field string) t03Case {
		return t03Case{name: name, js: obj(rest), code: CodeProtocolInvalidPayload, field: "/payload/object" + field}
	}
	pngSrc := `"` + t03PNGURL + `"`
	cases := []t03Case{
		// pattern fills: Fabric loads "source" as an image
		{name: "pattern source https", js: obj(`"fill":{"type":"pattern","source":"https://example.com/p.png"}`)},
		{name: "pattern source png data url", js: obj(`"fill":{"type":"pattern","source":` + pngSrc + `}`)},
		bad("pattern source private ip", `"fill":{"type":"pattern","source":"http://192.168.1.1/x.png"}`, "/fill/source"),
		bad("pattern source https private ip", `"fill":{"type":"pattern","source":"https://192.168.1.1/x.png"}`, "/fill/source"),
		bad("pattern source svg", `"fill":{"type":"pattern","source":"data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="}`, "/fill/source"),
		bad("pattern source not a string", `"fill":{"type":"pattern","source":{"u":1}}`, "/fill/source"),
		bad("stroke pattern source", `"stroke":{"type":"pattern","source":"https://localhost/x"}`, "/stroke/source"),
		bad("source in a group child", `"fill":null,"objects":[{"type":"rect","fill":{"source":"https://10.0.0.1/a.png"}}]`, "/objects/0/fill/source"),
		// other members: no loadable scheme
		{name: "plain strings", js: obj(`"fill":"#ff0000","fontFamily":"Arial","originX":"left","tag":"http","note":"https only"`)},
		bad("href javascript", `"href":"javascript:alert(1)"`, "/href"),
		bad("xlink:href http loopback", `"xlink:href":"http://127.0.0.1/"`, "/xlink:href"),
		bad("href https", `"href":"https://example.com/"`, "/href"),
		bad("href data", `"href":"data:text/html,<script>1</script>"`, "/href"),
		bad("href file", `"href":"file:///etc/passwd"`, "/href"),
		bad("href blob", `"href":"blob:https://example.com/uuid"`, "/href"),
		bad("href scheme-relative", `"href":"//evil.example/x"`, "/href"),
		bad("href backslashes", `"href":"\\\\evil.example\\x"`, "/href"),
		bad("href vbscript", `"href":"vbscript:msgbox(1)"`, "/href"),
		bad("href upper case", `"href":"JAVASCRIPT:alert(1)"`, "/href"),
		bad("href mixed case", `"href":"HtTpS://example.com"`, "/href"),
		bad("href leading space", `"href":"   javascript:alert(1)"`, "/href"),
		bad("href leading controls", `"href":"\u0001\u0002 \tjavascript:alert(1)"`, "/href"),
		bad("href control inside the scheme", `"href":"java\tscript:alert(1)"`, "/href"),
		bad("href newline inside the scheme", `"href":"jav\nascript:alert(1)"`, "/href"),
		bad("href zero-width inside the scheme", `"href":"java\u200bscript:alert(1)"`, "/href"),
		bad("url in an array", `"tags":["ok","http://192.168.0.1/"]`, "/tags/1"),
		bad("url in a nested object", `"meta":{"deep":{"link":"https://example.com"}}`, "/meta/deep/link"),
		bad("href in a group child", `"objects":[{"type":"rect","href":"javascript:1"}]`, "/objects/0/href"),
		{name: "text may hold a URL", js: t03WbUpsert(`{"type":"i-text","text":"see https://example.com and javascript:void"}`)},
		// clipPath and children are Fabric objects
		{name: "clipPath", js: obj(`"clipPath":{"type":"circle","radius":5}`)},
		{name: "clipPath null", js: obj(`"clipPath":null`)},
		{name: "clipPath with a group", js: obj(`"clipPath":{"type":"group","objects":[{"type":"rect"}]}`)},
		bad("clipPath unknown type", `"clipPath":{"type":"evil","objects":[{"type":"evil2"}]}`, "/clipPath/type"),
		bad("clipPath child unknown type", `"clipPath":{"type":"group","objects":[{"type":"evil2"}]}`, "/clipPath/objects/0/type"),
		bad("clipPath without a type", `"clipPath":{"radius":5}`, "/clipPath/type"),
		bad("clipPath not an object", `"clipPath":"x"`, "/clipPath"),
		bad("clipPath src", `"clipPath":{"type":"image","src":"https://127.0.0.1/a.png"}`, "/clipPath/src"),
		bad("clipPath inside a group child", `"objects":[{"type":"rect","clipPath":{"type":"evil"}}]`, "/objects/0/clipPath/type"),
		bad("clipPath inside a clipPath", `"clipPath":{"type":"rect","clipPath":{"type":"evil"}}`, "/clipPath/clipPath/type"),
		bad("nested objects array with a bad type", `"data":{"objects":[{"type":"evil"}]}`, "/data/objects/0/type"),
		// numbers
		{name: "number at the limit", js: obj(`"left":1e15,"top":-1e15`)},
		bad("number over the limit", `"left":1.0000001e15`, "/left"),
		bad("overflowing number", `"top":1e400`, "/top"),
		bad("negative overflowing number", `"top":-1e400`, "/top"),
		bad("overflow inside a path", `"path":[["L",1,1e999]]`, "/path/0/2"),
		bad("overflow in a nested object", `"shadow":{"offsetX":1e309}`, "/shadow/offsetX"),
		{name: "tiny number", js: obj(`"scaleX":1e-400`)},
		{name: "ten thousand C commands", js: t03WbUpsert(`{"type":"path","path":[` + t03Repeat(`["C",1,2,3,4,5,6],`, WbMaxObjectItems-1) + `["C",1,2,3,4,5,6]]}`)},
	}
	t03Run(t, cases, (*WbObjectUpsert).Validate)
}

func TestPayloadsWbObjectSanitisedOutputIsSafe(t *testing.T) {
	// What is stored and relayed is what was validated: the output of a successful
	// validation re-validates to the same bytes.
	in := `{"objectId":"o","object":{"type":"group","wbId":"x","objects":[{"type":"i-text","text":"é","version":"1","clipPath":{"type":"rect","authorId":"z"}}],"top":1.50}}`
	var p WbObjectUpsert
	if err := json.Unmarshal([]byte(in), &p); err != nil {
		t.Fatal(err)
	}
	if err := p.Validate(NewValidator()); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"wbId", "authorId", "version"} {
		if strings.Contains(string(p.Object), `"`+k+`"`) {
			t.Errorf("%s survived: %s", k, p.Object)
		}
	}
	again := WbObjectUpsert{ObjectID: "o", Object: append(json.RawMessage(nil), p.Object...)}
	if err := again.Validate(NewValidator()); err != nil || string(again.Object) != string(p.Object) {
		t.Fatalf("not idempotent: %v\n%s\n%s", err, p.Object, again.Object)
	}
}

func TestPayloadsWbHasLoadableScheme(t *testing.T) {
	for s, want := range map[string]bool{
		"":                               false,
		"hello":                          false,
		"http":                           false,
		"httpx://a":                      false,
		"javascript":                     false,
		"javascript:":                    true,
		"  javascript:x":                 true,
		"JaVaScRiPt:x":                   true,
		"//host":                         true,
		"/path":                          false,
		"data:":                          true,
		"data":                           false,
		"\u200bhttps:":                   true,
		"аttp:":                          false, // Cyrillic a: not a scheme
		"\\\\host\\share":                true,
		"x" + "javascript:":              false,
		"file:///x":                      true,
		"blob:abc":                       true,
		"mailto:a@b.c":                   false,
		"Arial, sans-serif":              false,
		"#ff0000":                        false,
		t03Repeat(" ", 100) + "http://x": true,
	} {
		if got := hasLoadableScheme(s); got != want {
			t.Errorf("hasLoadableScheme(%q) = %v, want %v", s, got, want)
		}
	}
}

func TestPayloadsWbNestedTypes(t *testing.T) {
	ok := func(name, js string) t03Case { return t03Case{name: name, js: t03WbUpsert(js)} }
	bad := func(name, js, field string) t03Case {
		return t03Case{name: name, js: t03WbUpsert(js), code: CodeProtocolInvalidPayload, field: "/payload/object" + field}
	}
	cases := []t03Case{
		// legitimate Fabric output
		ok("text on a path", `{"type":"i-text","text":"abc","path":{"type":"path","path":[["M",0,0],["C",1,2,3,4,5,6]],"left":1}}`),
		ok("pattern fill", `{"type":"rect","fill":{"type":"pattern","source":"https://example.com/p.png","repeat":"repeat"}}`),
		ok("linear gradient", `{"type":"rect","fill":{"type":"linear","coords":{"x1":0,"y1":0,"x2":1,"y2":1},"colorStops":[{"offset":0,"color":"#000000"},{"offset":1,"color":"#ffffff"}]}}`),
		ok("radial gradient", `{"type":"circle","fill":{"type":"radial","coords":{"r1":0,"r2":5},"colorStops":[]}}`),
		ok("shadow without a type", `{"type":"rect","shadow":{"color":"#000000","blur":5,"offsetX":1,"offsetY":1}}`),
		ok("shadow with a type", `{"type":"rect","shadow":{"type":"shadow","blur":5}}`),
		ok("image with a Grayscale filter", `{"type":"image","src":"https://example.com/a.png","filters":[{"type":"Grayscale","mode":"average"}]}`),
		ok("image with a BlendImage filter", `{"type":"image","src":"https://example.com/a.png","filters":[{"type":"BlendImage","mode":"mask","alpha":1,"image":{"type":"image","src":"https://example.com/m.png"}}]}`),
		ok("filters in lower case", `{"type":"image","src":"https://example.com/a.png","filters":[{"type":"grayscale"},{"type":"blendimage","image":{"type":"image","src":"https://example.com/m.png"}}]}`),
		ok("group with a layoutManager", `{"type":"group","objects":[{"type":"rect"}],"layoutManager":{"type":"layoutManager","strategy":"fit-content"}}`),
		ok("nested object without a type", `{"type":"rect","meta":{"a":1,"b":{"c":2}}}`),
		ok("every nested type", `{"type":"rect","filters":[`+t03NestedTypeObjects()+`]}`),
		// unknown classes
		bad("shadow of an unknown type", `{"type":"rect","shadow":{"type":"evil"}}`, "/shadow/type"),
		bad("path of a text of an unknown type", `{"type":"i-text","text":"x","path":{"type":"evil","path":[]}}`, "/path/type"),
		bad("path of a text of another known type", `{"type":"i-text","text":"x","path":{"type":"rect"}}`, "/path/type"),
		bad("path of a text without a type", `{"type":"i-text","text":"x","path":{"path":[]}}`, "/path/type"),
		bad("path of a text with a bad source", `{"type":"i-text","text":"x","path":{"type":"path","src":"https://10.0.0.1/x"}}`, "/path/src"),
		bad("fill of an unknown type", `{"type":"rect","fill":{"type":"evil"}}`, "/fill/type"),
		bad("type that is not a string", `{"type":"rect","shadow":{"type":5}}`, "/shadow/type"),
		bad("empty type", `{"type":"rect","shadow":{"type":""}}`, "/shadow/type"),
		bad("deeply nested", `{"type":"rect","a":{"b":{"c":[{"type":"evil"}]}}}`, "/a/b/c/0/type"),
		bad("filter of an unknown type", `{"type":"image","src":"https://example.com/a.png","filters":[{"type":"Grayscale"},{"type":"Evil"}]}`, "/filters/1/type"),
		bad("inside a group child", `{"type":"group","objects":[{"type":"rect","shadow":{"type":"evil"}}]}`, "/objects/0/shadow/type"),
		bad("inside a clipPath", `{"type":"rect","clipPath":{"type":"rect","fill":{"type":"evil"}}}`, "/clipPath/fill/type"),
	}
	t03Run(t, cases, (*WbObjectUpsert).Validate)

	t.Run("legitimate objects are not rewritten", func(t *testing.T) {
		obj := `{"type":"i-text","text":"abc","path":{"type":"path","path":[["M",0,0]]},"fill":{"type":"pattern","source":"https://example.com/p.png"},"shadow":{"blur":1}}`
		p := WbObjectUpsert{ObjectID: "o", Object: json.RawMessage(obj)}
		if err := p.Validate(NewValidator()); err != nil || string(p.Object) != obj {
			t.Fatalf("err=%v object=%s", err, p.Object)
		}
	})
	t.Run("the nested type set is pinned", func(t *testing.T) {
		want := "pattern,linear,radial,shadow,layoutManager,Blend,BlendColor,BlendImage,Blur,Brightness,ColorMatrix,Composed,Contrast,Convolute,Gamma,Grayscale,HueRotation,Invert,Mask,Multiply,Noise,Pixelate,RemoveColor,Resize,Saturation,Sepia,Tint,Vibrance"
		if got := strings.Join(WbNestedTypes, ","); got != want {
			t.Errorf("WbNestedTypes = %s", got)
		}
	})
}

// t03NestedTypeObjects lists one object per WbNestedTypes entry.
func t03NestedTypeObjects() string {
	parts := make([]string, len(WbNestedTypes))
	for i, ty := range WbNestedTypes {
		parts[i] = `{"type":"` + ty + `"}`
	}
	return strings.Join(parts, ",")
}
