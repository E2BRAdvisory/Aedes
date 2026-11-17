package protocol

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func t03Owner() string { return t03ID(1) }

// t03Points builds a JSON array of n points on a diagonal inside the unit square.
func t03Points(n int) string {
	var b strings.Builder
	b.WriteByte('[')
	for i := 0; i < n; i++ {
		if i > 0 {
			b.WriteByte(',')
		}
		f := float64(i%100) / 100
		fmt.Fprintf(&b, `{"x":%.2f,"y":%.2f}`, f, f)
	}
	b.WriteByte(']')
	return b.String()
}

func t03Shape(tool, color, width, points string) string {
	return `{"tool":"` + tool + `","color":"` + color + `","width":` + width + `,"points":` + points + `}`
}

const t03TextBody = `{"text":"hi","x":0.5,"y":0.5,"color":"#112233","fontSize":16,"bold":true,"italic":false,"underline":false,"strikethrough":false,"boxWidth":0.4,"textAlign":"left","backgroundColor":"transparent","rotation":0}`

// t03TextWith replaces one member of t03TextBody.
func t03TextWith(key, value string) string {
	var m map[string]json.RawMessage
	if err := json.Unmarshal([]byte(t03TextBody), &m); err != nil {
		panic(err)
	}
	m[key] = json.RawMessage(value)
	b, _ := json.Marshal(m)
	return string(b)
}

func TestPayloadsAnnotatePermissions(t *testing.T) {
	t03Run(t, []t03Case{
		{name: "valid", js: `{"screenOwnerId":"` + t03Owner() + `","allowed":false}`},
		{name: "bad owner", js: `{"screenOwnerId":"nope","allowed":true}`, code: CodeProtocolInvalidPayload, field: "/payload/screenOwnerId"},
		{name: "missing owner", js: `{"allowed":true}`, code: CodeProtocolInvalidPayload, field: "/payload/screenOwnerId"},
	}, (*AnnotatePermissions).Validate)
}

func TestPayloadsAnnotateStroke(t *testing.T) {
	o := t03Owner()
	st := func(body string) string { return `{"screenOwnerId":"` + o + `","stroke":` + body + `,"end":false}` }
	t03Run(t, []t03Case{
		{name: "pen", js: st(`{"points":[{"x":0,"y":1}],"tool":"pen","color":"#ff0000","width":0.01}`)},
		{name: "vanishing without color and width", js: st(`{"points":[{"x":0.5,"y":0.5}],"tool":"vanishing"}`)},
		{name: "128 points", js: st(`{"points":` + t03Points(128) + `,"tool":"pen"}`)},
		{name: "129 points", js: st(`{"points":` + t03Points(129) + `,"tool":"pen"}`), code: CodeProtocolInvalidPayload, field: "/payload/stroke/points"},
		{name: "no points", js: st(`{"points":[],"tool":"pen"}`), code: CodeProtocolInvalidPayload, field: "/payload/stroke/points"},
		{name: "point out of range", js: st(`{"points":[{"x":0.5,"y":0.5},{"x":1.01,"y":0.5}],"tool":"pen"}`), code: CodeProtocolInvalidPayload, field: "/payload/stroke/points/1/x"},
		{name: "negative point", js: st(`{"points":[{"x":0.5,"y":-0.01}],"tool":"pen"}`), code: CodeProtocolInvalidPayload, field: "/payload/stroke/points/0/y"},
		{name: "unknown tool", js: st(`{"points":[{"x":0,"y":0}],"tool":"brush"}`), code: CodeProtocolInvalidPayload, field: "/payload/stroke/tool"},
		{name: "bad color", js: st(`{"points":[{"x":0,"y":0}],"tool":"pen","color":"red"}`), code: CodeProtocolInvalidPayload, field: "/payload/stroke/color"},
		{name: "width too thin", js: st(`{"points":[{"x":0,"y":0}],"tool":"pen","width":0.0005}`), code: CodeProtocolInvalidPayload, field: "/payload/stroke/width"},
		{name: "width too thick", js: st(`{"points":[{"x":0,"y":0}],"tool":"pen","width":0.06}`), code: CodeProtocolInvalidPayload, field: "/payload/stroke/width"},
		{name: "wrong shape", js: st(`{"points":"x","tool":"pen"}`), code: CodeProtocolInvalidPayload, field: "/payload/stroke"},
		{name: "sealed", js: st(t03Sealed)},
		{name: "sealed skips plaintext rules", js: st(`{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"` + repeatStr("A", 8000) + `"}`)},
		{name: "sealed bad iv", js: st(`{"enc":"A256GCM","iv":"AA","ct":"AAAAAAAAAAAAAAAAAAAAAA"}`), code: CodeProtocolInvalidPayload, field: "/payload/stroke"},
		{name: "stroke missing", js: `{"screenOwnerId":"` + o + `","end":true}`, code: CodeProtocolInvalidPayload, field: "/payload/stroke"},
		{name: "bad owner", js: `{"screenOwnerId":"x","stroke":` + t03Sealed + `,"end":true}`, code: CodeProtocolInvalidPayload, field: "/payload/screenOwnerId"},
		{name: "too large for a default message", js: st(`{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"` + repeatStr("A", DefaultMessageMaxBytes) + `"}`), code: CodeProtocolTooLarge, field: "/payload/stroke"},
	}, (*AnnotateStroke).Validate)
}

func TestPayloadsAnnotateLaser(t *testing.T) {
	o := t03Owner()
	l := func(p string) string { return `{"screenOwnerId":"` + o + `","point":` + p + `,"end":false}` }
	t03Run(t, []t03Case{
		{name: "valid", js: l(`{"x":0,"y":1}`)},
		{name: "sealed", js: l(t03Sealed)},
		{name: "x over", js: l(`{"x":1.5,"y":0}`), code: CodeProtocolInvalidPayload, field: "/payload/point/x"},
		{name: "y under", js: l(`{"x":0.5,"y":-0.2}`), code: CodeProtocolInvalidPayload, field: "/payload/point/y"},
		{name: "an array is not a point", js: l(`[{"x":0,"y":0}]`), code: CodeProtocolInvalidPayload, field: "/payload/point"},
		{name: "missing", js: `{"screenOwnerId":"` + o + `","end":false}`, code: CodeProtocolInvalidPayload, field: "/payload/point"},
	}, (*AnnotateLaser).Validate)
}

func TestPayloadsAnnotateShapeCreate(t *testing.T) {
	o, d := t03Owner(), t03ID(2)
	c := func(shape string) string {
		return `{"screenOwnerId":"` + o + `","annotationId":"s:1","shape":` + shape + `}`
	}
	two := `[{"x":0.1,"y":0.1},{"x":0.9,"y":0.9}]`
	cases := []t03Case{
		{name: "pencil", js: c(t03Shape("pencil", "#00ff00", "0.01", two))},
		{name: "highlighter", js: c(t03Shape("highlighter", "#00ff00", "0.05", two))},
		{name: "circle", js: c(t03Shape("circle", "#00ff00", "0.001", two))},
		{name: "rectangle", js: c(t03Shape("rectangle", "#00ff00", "0.01", two))},
		{name: "diamond", js: c(t03Shape("diamond", "#00ff00", "0.01", two))},
		{name: "arrow", js: c(t03Shape("arrow", "#00ff00", "0.01", two))},
		{name: "2048 points", js: c(t03Shape("pencil", "#00ff00", "0.01", t03Points(2048)))},
		{name: "2049 points", js: c(t03Shape("pencil", "#00ff00", "0.01", t03Points(2049))), code: CodeProtocolInvalidPayload, field: "/payload/shape/points"},
		{name: "one point", js: c(t03Shape("pencil", "#00ff00", "0.01", `[{"x":0,"y":0}]`)), code: CodeProtocolInvalidPayload, field: "/payload/shape/points"},
		{name: "point over 1", js: c(t03Shape("pencil", "#00ff00", "0.01", `[{"x":0,"y":0},{"x":0.5,"y":1.0001}]`)), code: CodeProtocolInvalidPayload, field: "/payload/shape/points/1/y"},
		{name: "unknown tool", js: c(t03Shape("eraser", "#00ff00", "0.01", two)), code: CodeProtocolInvalidPayload, field: "/payload/shape/tool"},
		{name: "stroke tool is not a shape tool", js: c(t03Shape("pen", "#00ff00", "0.01", two)), code: CodeProtocolInvalidPayload, field: "/payload/shape/tool"},
		{name: "bad color", js: c(t03Shape("pencil", "00ff00", "0.01", two)), code: CodeProtocolInvalidPayload, field: "/payload/shape/color"},
		{name: "width under", js: c(t03Shape("pencil", "#00ff00", "0.0009", two)), code: CodeProtocolInvalidPayload, field: "/payload/shape/width"},
		{name: "width zero is not allowed here", js: c(t03Shape("pencil", "#00ff00", "0", two)), code: CodeProtocolInvalidPayload, field: "/payload/shape/width"},
		{name: "width over", js: c(t03Shape("pencil", "#00ff00", "0.051", two)), code: CodeProtocolInvalidPayload, field: "/payload/shape/width"},
		{name: "bad annotation id", js: `{"screenOwnerId":"` + o + `","annotationId":"a b","shape":` + t03Sealed + `}`, code: CodeProtocolInvalidPayload, field: "/payload/annotationId"},
		{name: "sealed", js: c(t03Sealed)},
		{name: "drawerId is ignored on create", js: `{"screenOwnerId":"` + o + `","annotationId":"s:1","shape":` + t03Sealed + `,"drawerId":"not even an id"}`},
		{name: "drawerId over", js: `{"screenOwnerId":"` + o + `","annotationId":"s:1","shape":` + t03Sealed + `,"drawerId":"` + d + `"}`},
	}
	t03Run(t, cases, (*AnnotateShapeCreate).Validate)

	t.Run("create clears drawerId", func(t *testing.T) {
		p := AnnotateShapeCreate{AnnotateTarget: AnnotateTarget{o}, AnnotationID: "s:1", Shape: json.RawMessage(t03Sealed), DrawerID: d}
		if err := p.Validate(NewValidator()); err != nil || p.DrawerID != "" {
			t.Fatalf("err=%v drawerId=%q", err, p.DrawerID)
		}
	})

	restore := []t03Case{
		{name: "restore", js: `{"screenOwnerId":"` + o + `","annotationId":"s:1","shape":` + t03Sealed + `,"drawerId":"` + d + `"}`},
		{name: "restore without drawerId", js: c(t03Sealed), code: CodeProtocolInvalidPayload, field: "/payload/drawerId"},
		{name: "restore with a bad drawerId", js: `{"screenOwnerId":"` + o + `","annotationId":"s:1","shape":` + t03Sealed + `,"drawerId":"x"}`, code: CodeProtocolInvalidPayload, field: "/payload/drawerId"},
		{name: "restore still validates the shape", js: `{"screenOwnerId":"` + o + `","annotationId":"s:1","shape":` + t03Shape("x", "#00ff00", "0.01", `[{"x":0,"y":0},{"x":1,"y":1}]`) + `,"drawerId":"` + d + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/shape/tool"},
	}
	t.Run("restore", func(t *testing.T) { t03Run(t, restore, (*AnnotateShapeCreate).ValidateRestore) })
}

func TestPayloadsAnnotateShapeMove(t *testing.T) {
	o := t03Owner()
	m := func(pts string) string {
		return `{"screenOwnerId":"` + o + `","annotationId":"s:1","points":` + pts + `}`
	}
	t03Run(t, []t03Case{
		{name: "valid", js: m(`[{"x":0,"y":0},{"x":1,"y":1}]`)},
		{name: "2048", js: m(t03Points(2048))},
		{name: "2049", js: m(t03Points(2049)), code: CodeProtocolInvalidPayload, field: "/payload/points"},
		{name: "one", js: m(`[{"x":0,"y":0}]`), code: CodeProtocolInvalidPayload, field: "/payload/points"},
		{name: "out of range", js: m(`[{"x":0,"y":0},{"x":2,"y":1}]`), code: CodeProtocolInvalidPayload, field: "/payload/points/1/x"},
		{name: "not an array", js: m(`{"x":0,"y":0}`), code: CodeProtocolInvalidPayload, field: "/payload/points"},
		{name: "sealed", js: m(t03Sealed)},
		{name: "bad annotation id", js: `{"screenOwnerId":"` + o + `","annotationId":"","points":` + t03Sealed + `}`, code: CodeProtocolInvalidPayload, field: "/payload/annotationId"},
	}, (*AnnotateShapeMove).Validate)
}

func TestPayloadsAnnotateRefAndClear(t *testing.T) {
	o := t03Owner()
	t03Run(t, []t03Case{
		{name: "valid", js: `{"screenOwnerId":"` + o + `","annotationId":"a-1_b:2"}`},
		{name: "bad annotation id", js: `{"screenOwnerId":"` + o + `","annotationId":"a.b"}`, code: CodeProtocolInvalidPayload, field: "/payload/annotationId"},
		{name: "101 chars", js: `{"screenOwnerId":"` + o + `","annotationId":"` + repeatStr("a", 101) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/annotationId"},
		{name: "bad owner", js: `{"screenOwnerId":"1","annotationId":"a"}`, code: CodeProtocolInvalidPayload, field: "/payload/screenOwnerId"},
	}, (*AnnotateRef).Validate)
	t03Run(t, []t03Case{
		{name: "valid", js: `{"screenOwnerId":"` + o + `"}`},
		{name: "bad owner", js: `{}`, code: CodeProtocolInvalidPayload, field: "/payload/screenOwnerId"},
	}, (*AnnotateClear).Validate)

	c := AnnotateClear{AnnotateTarget: AnnotateTarget{o}, DrawerID: t03ID(9), ClearAll: true}
	if err := c.Validate(NewValidator()); err != nil || c.DrawerID != "" || c.ClearAll {
		t.Fatalf("server-set fields not cleared: %+v %v", c, err)
	}
}

func TestPayloadsAnnotateText(t *testing.T) {
	o, d := t03Owner(), t03ID(2)
	x := func(body string) string {
		return `{"screenOwnerId":"` + o + `","annotationId":"t:1","text":` + body + `}`
	}
	cases := []t03Case{
		{name: "valid", js: x(t03TextBody)},
		{name: "multi-line text", js: x(t03TextWith("text", `"a\nb\tc"`))},
		{name: "1000 code points", js: x(t03TextWith("text", `"`+repeatStr("é", 1000)+`"`))},
		{name: "1001 code points", js: x(t03TextWith("text", `"`+repeatStr("é", 1001)+`"`)), code: CodeProtocolInvalidPayload, field: "/payload/text/text"},
		{name: "empty text", js: x(t03TextWith("text", `""`)), code: CodeProtocolInvalidPayload, field: "/payload/text/text"},
		{name: "blank text", js: x(t03TextWith("text", `"  \u200b "`)), code: CodeProtocolInvalidPayload, field: "/payload/text/text"},
		{name: "x over", js: x(t03TextWith("x", `1.2`)), code: CodeProtocolInvalidPayload, field: "/payload/text/x"},
		{name: "y under", js: x(t03TextWith("y", `-0.1`)), code: CodeProtocolInvalidPayload, field: "/payload/text/y"},
		{name: "bad color", js: x(t03TextWith("color", `"#12"`)), code: CodeProtocolInvalidPayload, field: "/payload/text/color"},
		{name: "fontSize 12", js: x(t03TextWith("fontSize", `12`))},
		{name: "fontSize 32", js: x(t03TextWith("fontSize", `32`))},
		{name: "fontSize 14", js: x(t03TextWith("fontSize", `14`)), code: CodeProtocolInvalidPayload, field: "/payload/text/fontSize"},
		{name: "fontSize 0", js: x(t03TextWith("fontSize", `0`)), code: CodeProtocolInvalidPayload, field: "/payload/text/fontSize"},
		{name: "boxWidth min", js: x(t03TextWith("boxWidth", `0.15`))},
		{name: "boxWidth max", js: x(t03TextWith("boxWidth", `0.8`))},
		{name: "boxWidth under", js: x(t03TextWith("boxWidth", `0.14`)), code: CodeProtocolInvalidPayload, field: "/payload/text/boxWidth"},
		{name: "boxWidth over", js: x(t03TextWith("boxWidth", `0.81`)), code: CodeProtocolInvalidPayload, field: "/payload/text/boxWidth"},
		{name: "center", js: x(t03TextWith("textAlign", `"center"`))},
		{name: "right", js: x(t03TextWith("textAlign", `"right"`))},
		{name: "bad align", js: x(t03TextWith("textAlign", `"justify"`)), code: CodeProtocolInvalidPayload, field: "/payload/text/textAlign"},
		{name: "background hex", js: x(t03TextWith("backgroundColor", `"#abcdef"`))},
		{name: "background name", js: x(t03TextWith("backgroundColor", `"white"`)), code: CodeProtocolInvalidPayload, field: "/payload/text/backgroundColor"},
		{name: "background empty", js: x(t03TextWith("backgroundColor", `""`)), code: CodeProtocolInvalidPayload, field: "/payload/text/backgroundColor"},
		{name: "rotation -45", js: x(t03TextWith("rotation", `-45`))},
		{name: "rotation 30", js: x(t03TextWith("rotation", `30`))},
		{name: "rotation 20", js: x(t03TextWith("rotation", `20`)), code: CodeProtocolInvalidPayload, field: "/payload/text/rotation"},
		{name: "rotation 90", js: x(t03TextWith("rotation", `90`)), code: CodeProtocolInvalidPayload, field: "/payload/text/rotation"},
		{name: "bold is not a boolean", js: x(t03TextWith("bold", `"yes"`)), code: CodeProtocolInvalidPayload, field: "/payload/text"},
		{name: "sealed", js: x(t03Sealed)},
		{name: "bad annotation id", js: `{"screenOwnerId":"` + o + `","annotationId":"a b","text":` + t03Sealed + `}`, code: CodeProtocolInvalidPayload, field: "/payload/annotationId"},
		{name: "missing text", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1"}`, code: CodeProtocolInvalidPayload, field: "/payload/text"},
	}
	t03Run(t, cases, (*AnnotateText).Validate)

	t.Run("draft", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "empty draft", js: x(t03TextWith("text", `""`))},
			{name: "1000", js: x(t03TextWith("text", `"`+repeatStr("a", 1000)+`"`))},
			{name: "1001", js: x(t03TextWith("text", `"`+repeatStr("a", 1001)+`"`)), code: CodeProtocolInvalidPayload, field: "/payload/text/text"},
			{name: "draft still checks the style", js: x(t03TextWith("fontSize", `14`)), code: CodeProtocolInvalidPayload, field: "/payload/text/fontSize"},
		}, (*AnnotateText).ValidateDraft)
	})
	t.Run("restore", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "valid", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","text":` + t03TextBody + `,"drawerId":"` + d + `"}`},
			{name: "no drawer", js: x(t03TextBody), code: CodeProtocolInvalidPayload, field: "/payload/drawerId"},
		}, (*AnnotateText).ValidateRestore)
	})

	t.Run("the body is canonical afterwards", func(t *testing.T) {
		p := AnnotateText{AnnotateTarget: AnnotateTarget{o}, AnnotationID: "t:1",
			Text: json.RawMessage(t03TextWith("text", `"  e\u0301\u202e  "`)), DrawerID: d}
		if err := p.Validate(NewValidator()); err != nil {
			t.Fatal(err)
		}
		var b TextBody
		if err := json.Unmarshal(p.Text, &b); err != nil {
			t.Fatal(err)
		}
		if b.Text != "é" || p.DrawerID != "" {
			t.Fatalf("text=%q drawerId=%q", b.Text, p.DrawerID)
		}
	})
	t.Run("unknown members are dropped", func(t *testing.T) {
		p := AnnotateText{AnnotateTarget: AnnotateTarget{o}, AnnotationID: "t:1",
			Text: json.RawMessage(t03TextWith("evil", `{"a":1}`))}
		if err := p.Validate(NewValidator()); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(p.Text), "evil") {
			t.Fatalf("unknown member relayed: %s", p.Text)
		}
	})
}

func TestPayloadsAnnotateTextMove(t *testing.T) {
	o := t03Owner()
	m := func(p string) string {
		return `{"screenOwnerId":"` + o + `","annotationId":"t:1","pos":` + p + `}`
	}
	t03Run(t, []t03Case{
		{name: "valid", js: m(`{"x":0.2,"y":0.3}`)},
		{name: "sealed", js: m(t03Sealed)},
		{name: "out of range", js: m(`{"x":0.2,"y":3}`), code: CodeProtocolInvalidPayload, field: "/payload/pos/y"},
		{name: "missing", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1"}`, code: CodeProtocolInvalidPayload, field: "/payload/pos"},
	}, (*AnnotateTextMove).Validate)
}

// Full-precision coordinates: JavaScript prints a double with up to 17
// significant digits. 0.12345678901234568 is the usual case (19 characters),
// 0.0012345678901234567 the longest one that real drawing produces (21).
const (
	t03FullPrecision = "0.12345678901234568"
	t03LongPrecision = "0.0012345678901234567"
)

// t03PointsOf builds a JSON array of n points whose coordinates are num.
func t03PointsOf(n int, num string) string {
	pt := `{"x":` + num + `,"y":` + num + `}`
	return "[" + strings.TrimSuffix(strings.Repeat(pt+",", n), ",") + "]"
}

// t03SealedOfPlain returns a Sealed wrapper for a plaintext of n bytes: the
// ciphertext is n+16 bytes (GCM tag), base64url without padding.
func t03SealedOfPlain(n int) string {
	return `{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"` + strings.Repeat("A", base64.RawURLEncoding.EncodedLen(n+SealedTagBytes)) + `","kid":"a1b2c3d4"}`
}

func TestPayloadsAnnotateNullAndMissing(t *testing.T) {
	o := t03Owner()
	laser := func(p string) string { return `{"screenOwnerId":"` + o + `","point":` + p + `,"end":false}` }
	t03Run(t, []t03Case{
		{name: "null point", js: laser(`null`), code: CodeProtocolInvalidPayload, field: "/payload/point"},
		{name: "empty point", js: laser(`{}`), code: CodeProtocolInvalidPayload, field: "/payload/point/x"},
		{name: "point without y", js: laser(`{"x":0.5}`), code: CodeProtocolInvalidPayload, field: "/payload/point/y"},
		{name: "point with a null coordinate", js: laser(`{"x":0.5,"y":null}`), code: CodeProtocolInvalidPayload, field: "/payload/point/y"},
		{name: "point with exact zero", js: laser(`{"x":0,"y":0}`)},
		{name: "sealed null is not sealed", js: laser(`null`), code: CodeProtocolInvalidPayload, field: "/payload/point"},
	}, (*AnnotateLaser).Validate)
	t03Run(t, []t03Case{
		{name: "null stroke", js: `{"screenOwnerId":"` + o + `","stroke":null,"end":false}`, code: CodeProtocolInvalidPayload, field: "/payload/stroke"},
		{name: "empty stroke", js: `{"screenOwnerId":"` + o + `","stroke":{},"end":false}`, code: CodeProtocolInvalidPayload, field: "/payload/stroke/points"},
		{name: "stroke without tool", js: `{"screenOwnerId":"` + o + `","stroke":{"points":[{"x":0,"y":0}]},"end":false}`, code: CodeProtocolInvalidPayload, field: "/payload/stroke/tool"},
		{name: "stroke with null points", js: `{"screenOwnerId":"` + o + `","stroke":{"points":null,"tool":"pen"},"end":false}`, code: CodeProtocolInvalidPayload, field: "/payload/stroke/points"},
	}, (*AnnotateStroke).Validate)
	t03Run(t, []t03Case{
		{name: "null shape", js: `{"screenOwnerId":"` + o + `","annotationId":"s:1","shape":null}`, code: CodeProtocolInvalidPayload, field: "/payload/shape"},
		{name: "shape without width", js: `{"screenOwnerId":"` + o + `","annotationId":"s:1","shape":{"tool":"pencil","color":"#00ff00","points":[{"x":0,"y":0},{"x":1,"y":1}]}}`, code: CodeProtocolInvalidPayload, field: "/payload/shape/width"},
		{name: "shape without color", js: `{"screenOwnerId":"` + o + `","annotationId":"s:1","shape":{"tool":"pencil","width":0.01,"points":[{"x":0,"y":0},{"x":1,"y":1}]}}`, code: CodeProtocolInvalidPayload, field: "/payload/shape/color"},
	}, (*AnnotateShapeCreate).Validate)
	t03Run(t, []t03Case{
		{name: "null points", js: `{"screenOwnerId":"` + o + `","annotationId":"s:1","points":null}`, code: CodeProtocolInvalidPayload, field: "/payload/points"},
	}, (*AnnotateShapeMove).Validate)
	t03Run(t, []t03Case{
		{name: "null text", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","text":null}`, code: CodeProtocolInvalidPayload, field: "/payload/text"},
		{name: "text without fontSize", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","text":` + t03TextWithout("fontSize") + `}`, code: CodeProtocolInvalidPayload, field: "/payload/text/fontSize"},
		{name: "text without x", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","text":` + t03TextWithout("x") + `}`, code: CodeProtocolInvalidPayload, field: "/payload/text/x"},
		{name: "text without boxWidth", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","text":` + t03TextWithout("boxWidth") + `}`, code: CodeProtocolInvalidPayload, field: "/payload/text/boxWidth"},
		{name: "text without bold", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","text":` + t03TextWithout("bold") + `}`, code: CodeProtocolInvalidPayload, field: "/payload/text/bold"},
		{name: "text without italic", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","text":` + t03TextWithout("italic") + `}`, code: CodeProtocolInvalidPayload, field: "/payload/text/italic"},
		{name: "text without underline", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","text":` + t03TextWithout("underline") + `}`, code: CodeProtocolInvalidPayload, field: "/payload/text/underline"},
		{name: "text without strikethrough", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","text":` + t03TextWithout("strikethrough") + `}`, code: CodeProtocolInvalidPayload, field: "/payload/text/strikethrough"},
		{name: "text without rotation", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","text":` + t03TextWithout("rotation") + `}`, code: CodeProtocolInvalidPayload, field: "/payload/text/rotation"},
		{name: "text without textAlign", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","text":` + t03TextWithout("textAlign") + `}`, code: CodeProtocolInvalidPayload, field: "/payload/text/textAlign"},
		{name: "text without backgroundColor", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","text":` + t03TextWithout("backgroundColor") + `}`, code: CodeProtocolInvalidPayload, field: "/payload/text/backgroundColor"},
		{name: "text with a null boolean", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","text":` + t03TextWith("italic", "null") + `}`, code: CodeProtocolInvalidPayload, field: "/payload/text/italic"},
	}, (*AnnotateText).Validate)
	t03Run(t, []t03Case{
		{name: "null pos", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","pos":null}`, code: CodeProtocolInvalidPayload, field: "/payload/pos"},
		{name: "empty pos", js: `{"screenOwnerId":"` + o + `","annotationId":"t:1","pos":{}}`, code: CodeProtocolInvalidPayload, field: "/payload/pos/x"},
	}, (*AnnotateTextMove).Validate)
}

// t03Escaped returns n code points written as escaped surrogate pairs (12 bytes each), the longest JSON form.
func t03Escaped(n int) string {
	return strings.Repeat("\\"+"ud83d"+"\\"+"ude00", n)
}

// t03TextWithout removes members from t03TextBody.
func t03TextWithout(keys ...string) string {
	var m map[string]json.RawMessage
	if err := json.Unmarshal([]byte(t03TextBody), &m); err != nil {
		panic(err)
	}
	for _, k := range keys {
		delete(m, k)
	}
	b, _ := json.Marshal(m)
	return string(b)
}

func TestPayloadsAnnotateFullPrecision(t *testing.T) {
	o := t03Owner()
	shape := func(num string, n int) string {
		return t03Shape("pencil", "#00ff00", "0.012345678901234568", t03PointsOf(n, num))
	}
	create := func(body string) string {
		return `{"screenOwnerId":"` + o + `","annotationId":"s:1","shape":` + body + `}`
	}
	move := func(body string) string {
		return `{"screenOwnerId":"` + o + `","annotationId":"s:1","points":` + body + `}`
	}
	// Sealed wrapper around the full-precision plaintext of 2048 points.
	sealedFor := func(num string) string {
		return t03SealedOfPlain(len(shape(num, AnnotateShapePointsMax)))
	}
	t03Run(t, []t03Case{
		{name: "2048 points, 19-character coordinates", js: create(shape(t03FullPrecision, 2048))},
		{name: "2048 points, 21-character coordinates", js: create(shape(t03LongPrecision, 2048))},
		{name: "sealed, 19-character coordinates", js: create(sealedFor(t03FullPrecision))},
		{name: "sealed, 21-character coordinates", js: create(sealedFor(t03LongPrecision))},
		{name: "2049 points at full precision", js: create(shape(t03FullPrecision, 2049)), code: CodeProtocolInvalidPayload, field: "/payload/shape/points"},
	}, (*AnnotateShapeCreate).Validate)
	t03Run(t, []t03Case{
		{name: "move 2048 points, full precision", js: move(t03PointsOf(2048, t03FullPrecision))},
		{name: "move 2048 points, 21-character coordinates", js: move(t03PointsOf(2048, t03LongPrecision))},
		{name: "move sealed", js: move(t03SealedOfPlain(len(t03PointsOf(2048, t03LongPrecision))))},
	}, (*AnnotateShapeMove).Validate)
	t.Run("restore", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "full precision", js: `{"screenOwnerId":"` + o + `","annotationId":"s:1","shape":` + shape(t03FullPrecision, 2048) + `,"drawerId":"` + t03ID(2) + `"}`},
		}, (*AnnotateShapeCreate).ValidateRestore)
	})

	t.Run("limit is exact", func(t *testing.T) {
		// JSON allows white space: pad right after the opening brace to an exact size.
		pad := func(body string, size int) string { return "{" + strings.Repeat(" ", size-len(body)) + body[1:] }
		body := shape(t03LongPrecision, 2048)
		t03Expect(t, validateShapeField(create(pad(body, AnnotateShapeMaxBytes))), "", "")
		t03Expect(t, validateShapeField(create(pad(body, AnnotateShapeMaxBytes+1))), CodeProtocolTooLarge, "/payload/shape")
		sealed := t03SealedOfPlain(120_000)
		t03Expect(t, validateShapeField(create(pad(sealed, AnnotateShapeMaxBytes))), "", "")
		t03Expect(t, validateShapeField(create(pad(sealed, AnnotateShapeMaxBytes+1))), CodeProtocolTooLarge, "/payload/shape")
	})
	t.Run("the other bodies keep the default limit", func(t *testing.T) {
		big := `{"screenOwnerId":"` + o + `","point":{"x":0.5,"y":0.5` + strings.Repeat(" ", DefaultMessageMaxBytes) + `},"end":false}`
		var p AnnotateLaser
		if err := json.Unmarshal([]byte(big), &p); err != nil {
			t.Fatal(err)
		}
		t03Expect(t, p.Validate(NewValidator()), CodeProtocolTooLarge, "/payload/point")
	})
}

func validateShapeField(js string) error {
	var p AnnotateShapeCreate
	if err := json.Unmarshal([]byte(js), &p); err != nil {
		return err
	}
	return p.Validate(NewValidator())
}

// TestPayloadsSealableBodyWorstCases measures the largest admitted body of every
// Sealable field at full precision, plaintext and sealed, and pins the byte and
// token limits to them.
func TestPayloadsSealableBodyWorstCases(t *testing.T) {
	sealedLen := func(plain int) int { return len(t03SealedOfPlain(plain)) }
	shape2048 := len(t03Shape("pencil", "#00ff00", "0.012345678901234568", t03PointsOf(2048, t03LongPrecision)))
	shape2048Typical := len(t03Shape("pencil", "#00ff00", "0.012345678901234568", t03PointsOf(2048, t03FullPrecision)))
	stroke128 := len(`{"points":` + t03PointsOf(128, t03LongPrecision) + `,"tool":"vanishing","color":"#ffffff","width":0.012345678901234568}`)
	// A text of 1000 code points where every one is escaped as a surrogate pair (12 bytes), the worst JSON form.
	text := len(t03TextWith("text", `"`+t03Escaped(1000)+`"`))
	fileMeta := len(`{"name":"` + t03Escaped(255) + `","size":9007199254740991,"mime":"` + strings.Repeat("m", 127) + `","sha256":true}`)

	rows := []struct {
		name          string
		plain, sealed int
		limit         int
	}{
		{"shape / shape move, 2048 points, 21-char coordinates", shape2048, sealedLen(shape2048), AnnotateShapeMaxBytes},
		{"shape / shape move, 2048 points, 19-char coordinates", shape2048Typical, sealedLen(shape2048Typical), AnnotateShapeMaxBytes},
		{"stroke, 128 points", stroke128, sealedLen(stroke128), DefaultMessageMaxBytes},
		{"text body, 1000 escaped code points", text, sealedLen(text), DefaultMessageMaxBytes},
		{"file meta, 255 escaped code points", fileMeta, sealedLen(fileMeta), DefaultMessageMaxBytes},
	}
	for _, r := range rows {
		t.Logf("%-55s plaintext %7d B, sealed %7d B, limit %7d B", r.name, r.plain, r.sealed, r.limit)
		if r.plain > r.limit || r.sealed > r.limit {
			t.Errorf("%s: plaintext %d / sealed %d exceed the limit %d", r.name, r.plain, r.sealed, r.limit)
		}
	}
	// The shape is the only body that does not fit the default limit at full precision.
	if shape2048Typical <= DefaultMessageMaxBytes {
		t.Errorf("a 2048-point shape at full precision (%d B) fits the default limit: AnnotateShapeMaxBytes is not needed", shape2048Typical)
	}
	if AnnotateShapeEnvelopeMaxBytes != AnnotateShapeMaxBytes+AnnotateEnvelopeOverhead || AnnotateShapeMaxBytes != 160<<10 || AnnotateShapeTokensMax != 12_000 {
		t.Errorf("shape limits drifted: %d %d %d", AnnotateShapeMaxBytes, AnnotateShapeEnvelopeMaxBytes, AnnotateShapeTokensMax)
	}
	// Tokens: 5 per point plus the fixed members stay under the budget and above the default one.
	tokens := 5*AnnotateShapePointsMax + 30
	if tokens > AnnotateShapeTokensMax || tokens <= DefaultJSONTokensMax {
		t.Errorf("token budget %d does not fit a 2048-point shape (%d tokens, default %d)", AnnotateShapeTokensMax, tokens, DefaultJSONTokensMax)
	}
	// And the envelope around the largest shape fits the envelope limit.
	env := `{"screenOwnerId":"` + t03Owner() + `","annotationId":"` + strings.Repeat("a", 100) + `","shape":` + strings.Repeat("x", shape2048) + `,"drawerId":"` + t03ID(2) + `"}`
	if len(env)+400 > AnnotateShapeEnvelopeMaxBytes { // 400: envelope members (id, type, roomId, targetPeerId, timestamp)
		t.Errorf("envelope of the largest shape (%d B + envelope) exceeds %d", len(env), AnnotateShapeEnvelopeMaxBytes)
	}
}

func TestPayloadsAnnotateStrictPoints(t *testing.T) {
	o := t03Owner()
	stroke := func(pts string) string {
		return `{"screenOwnerId":"` + o + `","stroke":{"points":` + pts + `,"tool":"pen"},"end":false}`
	}
	shape := func(pts string) string {
		return `{"screenOwnerId":"` + o + `","annotationId":"s:1","shape":` + t03Shape("pencil", "#00ff00", "0.01", pts) + `}`
	}
	move := func(pts string) string {
		return `{"screenOwnerId":"` + o + `","annotationId":"s:1","points":` + pts + `}`
	}
	t.Run("stroke", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "valid", js: stroke(`[{"x":0.1,"y":0.2},{"x":1,"y":0}]`)},
			{name: "null element", js: stroke(`[null]`), code: CodeProtocolInvalidPayload, field: "/payload/stroke"},
			{name: "null elements", js: stroke(`[{"x":0.1,"y":0.2},null]`), code: CodeProtocolInvalidPayload, field: "/payload/stroke"},
			{name: "empty element", js: stroke(`[{}]`), code: CodeProtocolInvalidPayload, field: "/payload/stroke"},
			{name: "element with one coordinate", js: stroke(`[{"x":1}]`), code: CodeProtocolInvalidPayload, field: "/payload/stroke"},
			{name: "element with an extra member", js: stroke(`[{"x":1,"y":1,"z":3}]`), code: CodeProtocolInvalidPayload, field: "/payload/stroke"},
			{name: "element as an array", js: stroke(`[[0.5,0.5]]`), code: CodeProtocolInvalidPayload, field: "/payload/stroke"},
		}, (*AnnotateStroke).Validate)
	})
	t.Run("shape", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "empty and partial elements", js: shape(`[{},{"x":1}]`), code: CodeProtocolInvalidPayload, field: "/payload/shape"},
			{name: "null elements", js: shape(`[null,null]`), code: CodeProtocolInvalidPayload, field: "/payload/shape"},
			{name: "null coordinate", js: shape(`[{"x":0,"y":0},{"x":0,"y":null}]`), code: CodeProtocolInvalidPayload, field: "/payload/shape"},
			{name: "string coordinate", js: shape(`[{"x":0,"y":0},{"x":"1","y":0}]`), code: CodeProtocolInvalidPayload, field: "/payload/shape"},
			{name: "valid", js: shape(`[{"x":0,"y":0},{"x":1,"y":1}]`)},
		}, (*AnnotateShapeCreate).Validate)
	})
	t.Run("move", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "null elements", js: move(`[null,null]`), code: CodeProtocolInvalidPayload, field: "/payload/points"},
			{name: "empty elements", js: move(`[{},{}]`), code: CodeProtocolInvalidPayload, field: "/payload/points"},
			{name: "valid", js: move(`[{"x":0,"y":0},{"x":1,"y":1}]`)},
		}, (*AnnotateShapeMove).Validate)
	})
	t.Run("laser and text position", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "extra member", js: `{"screenOwnerId":"` + o + `","point":{"x":0,"y":0,"z":1},"end":false}`, code: CodeProtocolInvalidPayload, field: "/payload/point"},
		}, (*AnnotateLaser).Validate)
	})
}

func TestPayloadsPointUnmarshal(t *testing.T) {
	good := map[string]Point{
		`{"x":0.25,"y":1}`:           {0.25, 1},
		` { "y" : -2 , "x" : 3e0 } `: {3, -2},
		`{"x":0,"y":0}`:              {0, 0},
		"{\"x\":1,\n\"y\":2}":        {1, 2},
	}
	for in, want := range good {
		var p Point
		if err := json.Unmarshal([]byte(in), &p); err != nil || p != want {
			t.Errorf("%s: %+v %v, want %+v", in, p, err, want)
		}
	}
	for _, in := range []string{
		`null`, `{}`, `[]`, `[1,2]`, `"x"`, `5`, `true`,
		`{"x":1}`, `{"y":1}`, `{"x":1,"y":null}`, `{"x":null,"y":1}`, `{"x":"1","y":1}`, `{"x":true,"y":1}`,
		`{"x":1,"y":2,"z":3}`, `{"x":1,"x":2,"y":3}`, `{"x":1,"y":2,"y":3}`, `{"X":1,"y":2}`, `{"x":1e400,"y":0}`,
		`{"x":{},"y":0}`, `{"x":[1],"y":0}`, `{"x":1,"y":2,}`, `{"x":1 "y":2}`, `{"\u0078":1,"y":2}`,
	} {
		var p Point
		if err := json.Unmarshal([]byte(in), &p); err == nil {
			t.Errorf("%s accepted as %+v", in, p)
		}
	}
	// Direct calls with malformed bytes never panic.
	for _, in := range []string{``, `{`, `{"`, `{"x`, `{"x"`, `{"x":`, `{"x":1`, `{"x":1,`, `{"x":1,"y"`, `{"x":1,"y":2`, `{"x":-`, `}`} {
		var p Point
		if err := p.UnmarshalJSON([]byte(in)); err == nil {
			t.Errorf("%q accepted", in)
		}
	}
	// What is emitted does not change.
	b, _ := json.Marshal(Point{X: 0.25, Y: 1})
	if string(b) != `{"x":0.25,"y":1}` {
		t.Errorf("Point JSON = %s", b)
	}
}
