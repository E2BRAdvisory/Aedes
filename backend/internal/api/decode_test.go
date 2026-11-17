package api

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

type t04Doc struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
}

func t04Post(body, contentType string) (*httptest.ResponseRecorder, *http.Request) {
	req := httptest.NewRequest(http.MethodPost, "/api/v1/x", strings.NewReader(body))
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	return httptest.NewRecorder(), req
}

// TestBodyLimits covers S4.5-07: request bodies are capped (1 MiB, 25 MiB for
// transcription) and JSON decoding rejects unknown fields.
func TestBodyLimits(t *testing.T) {
	if MaxJSONBodyBytes != 1<<20 || MaxAudioBodyBytes != 25<<20 {
		t.Fatalf("limits = %d / %d, want 1 MiB / 25 MiB", MaxJSONBodyBytes, MaxAudioBodyBytes)
	}

	t.Run("JSON body at the limit passes, one byte over is 413", func(t *testing.T) {
		pad := func(n int) string { return `{"name":"` + strings.Repeat("a", n-len(`{"name":""}`)) + `"}` }
		w, r := t04Post(pad(int(MaxJSONBodyBytes)), "application/json")
		var d t04Doc
		if err := DecodeJSON(w, r, &d, 0); err != nil {
			t.Fatalf("a body of exactly the limit was refused: %v", err)
		}
		w, r = t04Post(pad(int(MaxJSONBodyBytes)+1), "application/json")
		err := DecodeJSON(w, r, &d, 0)
		if protocol.CodeOf(err) != protocol.CodeAPIPayloadTooLarge {
			t.Fatalf("err = %v, want api.payload_too_large", err)
		}
	})

	t.Run("declared Content-Length over the cap is refused without reading", func(t *testing.T) {
		w, r := t04Post("{}", "application/json")
		r.ContentLength = MaxJSONBodyBytes + 1
		r.Body = io.NopCloser(readerFailing{})
		if err := DecodeJSON(w, r, &t04Doc{}, 0); protocol.CodeOf(err) != protocol.CodeAPIPayloadTooLarge {
			t.Fatalf("err = %v", err)
		}
	})

	t.Run("an undeclared (chunked) body is cut at the cap", func(t *testing.T) {
		w, r := t04Post(`{"name":"`+strings.Repeat("a", 4096)+`"}`, "application/json")
		r.ContentLength = -1
		err := DecodeJSON(w, r, &t04Doc{}, 1024)
		if protocol.CodeOf(err) != protocol.CodeAPIPayloadTooLarge {
			t.Fatalf("err = %v", err)
		}
		rec := httptest.NewRecorder()
		WriteErrorFrom(rec, r, nil, err)
		if rec.Code != 413 {
			t.Fatalf("status = %d", rec.Code)
		}
	})

	t.Run("the transcription cap is 25 MiB", func(t *testing.T) {
		w, r := t04Post("", "audio/webm")
		r.ContentLength = MaxAudioBodyBytes
		if err := LimitBody(w, r, MaxAudioBodyBytes); err != nil {
			t.Fatalf("25 MiB refused: %v", err)
		}
		r.ContentLength = MaxAudioBodyBytes + 1
		if err := LimitBody(w, r, MaxAudioBodyBytes); protocol.CodeOf(err) != protocol.CodeAPIPayloadTooLarge {
			t.Fatalf("25 MiB + 1 accepted: %v", err)
		}
		// Reading past the cap fails with the typed error WriteErrorFrom understands.
		w, r = t04Post(strings.Repeat("x", 100), "audio/webm")
		r.ContentLength = -1
		if err := LimitBody(w, r, 10); err != nil {
			t.Fatal(err)
		}
		_, err := io.ReadAll(r.Body)
		var mbe *http.MaxBytesError
		if !errors.As(err, &mbe) || mbe.Limit != 10 {
			t.Fatalf("read error = %v, want *http.MaxBytesError", err)
		}
	})

	t.Run("unknown fields are rejected", func(t *testing.T) {
		w, r := t04Post(`{"name":"a","extra":1}`, "application/json")
		err := DecodeJSON(w, r, &t04Doc{}, 0)
		var ce *protocol.CodedError
		if !errors.As(err, &ce) || ce.Code != protocol.CodeAPIBadRequest || ce.Field != "extra" {
			t.Fatalf("err = %#v, want api.bad_request on field extra", err)
		}
	})
}

type readerFailing struct{}

func (readerFailing) Read([]byte) (int, error) { return 0, errors.New("the body must not be read") }

func TestDecodeJSON(t *testing.T) {
	cases := []struct {
		name, body, ctype string
		code              protocol.ErrorCode // "" = success
		field             string
		want              t04Doc
	}{
		{"valid", `{"name":"x","count":2}`, "application/json", "", "", t04Doc{"x", 2}},
		{"charset utf-8", `{"name":"x"}`, "application/json; charset=utf-8", "", "", t04Doc{Name: "x"}},
		{"surrounding whitespace", " \n{\"name\":\"x\"}\n ", "application/json", "", "", t04Doc{Name: "x"}},
		{"media type is case-insensitive", `{"name":"x"}`, "Application/JSON", "", "", t04Doc{Name: "x"}},

		{"no content type", `{}`, "", protocol.CodeAPIUnsupportedMediaType, "", t04Doc{}},
		{"form", `a=b`, "application/x-www-form-urlencoded", protocol.CodeAPIUnsupportedMediaType, "", t04Doc{}},
		{"text/plain (a CORS-simple request)", `{}`, "text/plain", protocol.CodeAPIUnsupportedMediaType, "", t04Doc{}},
		{"other charset", `{}`, "application/json; charset=utf-16", protocol.CodeAPIUnsupportedMediaType, "", t04Doc{}},
		{"malformed content type", `{}`, "application/json;;;=", protocol.CodeAPIUnsupportedMediaType, "", t04Doc{}},
		{"json-like type", `{}`, "application/jsonp", protocol.CodeAPIUnsupportedMediaType, "", t04Doc{}},

		{"empty body", ``, "application/json", protocol.CodeAPIBadRequest, "", t04Doc{}},
		{"not JSON", `nope`, "application/json", protocol.CodeAPIBadRequest, "", t04Doc{}},
		{"truncated", `{"name":"x"`, "application/json", protocol.CodeAPIBadRequest, "", t04Doc{}},
		{"wrong type", `{"count":"two"}`, "application/json", protocol.CodeAPIBadRequest, "count", t04Doc{}},
		{"array for an object", `[]`, "application/json", protocol.CodeAPIBadRequest, "", t04Doc{}},
		{"unknown field", `{"nmae":"x"}`, "application/json", protocol.CodeAPIBadRequest, "nmae", t04Doc{}},
		{"unknown field with a hostile name", "{\"a\\u0000b\":1}", "application/json", protocol.CodeAPIBadRequest, "", t04Doc{}},
		{"trailing second value", `{"name":"x"}{"name":"y"}`, "application/json", protocol.CodeAPIBadRequest, "", t04Doc{}},
		{"trailing garbage", `{"name":"x"} trailing`, "application/json", protocol.CodeAPIBadRequest, "", t04Doc{}},
		{"trailing comma-separated value", `{"name":"x"},{}`, "application/json", protocol.CodeAPIBadRequest, "", t04Doc{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w, r := t04Post(tc.body, tc.ctype)
			var got t04Doc
			err := DecodeJSON(w, r, &got, 0)
			if tc.code == "" {
				if err != nil || got != tc.want {
					t.Fatalf("got %+v, %v; want %+v", got, err, tc.want)
				}
				return
			}
			var ce *protocol.CodedError
			if !errors.As(err, &ce) || ce.Code != tc.code || ce.Field != tc.field {
				t.Fatalf("err = %#v, want code %s field %q", err, tc.code, tc.field)
			}
			// Fixed messages only: nothing of the decoder's text or of the body.
			if strings.Contains(ce.Message, "json:") || strings.Contains(ce.Message, "cannot unmarshal") || strings.Contains(ce.Message, "invalid character") {
				t.Fatalf("decoder text in the message: %q", ce.Message)
			}
			rec := httptest.NewRecorder()
			WriteErrorFrom(rec, r, nil, err)
			if rec.Code != StatusOf(tc.code) {
				t.Fatalf("status = %d", rec.Code)
			}
		})
	}
}

func TestDecodeJSONFieldNameIsBounded(t *testing.T) {
	w, r := t04Post(`{"`+strings.Repeat("f", 500)+`":1}`, "application/json")
	var ce *protocol.CodedError
	if err := DecodeJSON(w, r, &t04Doc{}, 0); !errors.As(err, &ce) || len(ce.Field) > maxFieldName {
		t.Fatalf("err = %#v", err)
	}
}
