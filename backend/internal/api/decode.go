package api

import (
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Request body limits ([01] 4.5, security checklist S4.5-07).
const (
	// MaxJSONBodyBytes is the limit of every JSON request body (1 MiB).
	MaxJSONBodyBytes int64 = 1 << 20
	// MaxAudioBodyBytes is the limit of the transcription upload (25 MiB).
	MaxAudioBodyBytes int64 = 25 << 20
)

// LimitBody caps the body of r at maxBytes (MaxJSONBodyBytes when <= 0). A
// declared Content-Length above the cap is refused at once, without reading;
// otherwise reading past the cap fails with *http.MaxBytesError, which
// WriteErrorFrom answers as 413 api.payload_too_large, and the connection is
// closed after the response. The returned error is already coded.
func LimitBody(w http.ResponseWriter, r *http.Request, maxBytes int64) error {
	if maxBytes <= 0 {
		maxBytes = MaxJSONBodyBytes
	}
	if r.ContentLength > maxBytes {
		return tooLarge(maxBytes)
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	return nil
}

func tooLarge(limit int64) error {
	return &protocol.CodedError{
		Code:    protocol.CodeAPIPayloadTooLarge,
		Message: "Request body exceeds the maximum size (" + strconv.FormatInt(limit, 10) + " bytes).",
	}
}

// DecodeJSON reads the JSON body of r into dst, strictly: the Content-Type must
// be application/json (UTF-8), the body at most maxBytes (MaxJSONBodyBytes
// when <= 0), exactly one JSON value (trailing data is refused) and no field
// that dst does not declare. The error is a *protocol.CodedError that carries
// no decoder text, only fixed messages and, for an unknown or mistyped field,
// its name in Field: api.unsupported_media_type, api.payload_too_large or
// api.bad_request. Hand it to WriteErrorFrom.
func DecodeJSON(w http.ResponseWriter, r *http.Request, dst any, maxBytes int64) error {
	if mt, params, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" ||
		(params["charset"] != "" && !strings.EqualFold(params["charset"], "utf-8")) {
		return protocol.NewError(protocol.CodeAPIUnsupportedMediaType, "", "Content-Type must be application/json.")
	}
	if err := LimitBody(w, r, maxBytes); err != nil {
		return err
	}
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return decodeError(err)
	}
	var extra json.RawMessage
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		if err != nil {
			if coded := decodeError(err); protocol.CodeOf(coded) == protocol.CodeAPIPayloadTooLarge {
				return coded
			}
		}
		return protocol.NewError(protocol.CodeAPIBadRequest, "", "Request body must contain a single JSON value.")
	}
	return nil
}

// maxFieldName bounds the user-controlled field name echoed in a body error.
const maxFieldName = 64

func decodeError(err error) error {
	var (
		maxErr  *http.MaxBytesError
		typeErr *json.UnmarshalTypeError
		synErr  *json.SyntaxError
	)
	switch {
	case errors.As(err, &maxErr):
		return tooLarge(maxErr.Limit)
	case errors.Is(err, io.EOF):
		return protocol.NewError(protocol.CodeAPIBadRequest, "", "Request body is empty.")
	case errors.As(err, &typeErr):
		return protocol.NewError(protocol.CodeAPIBadRequest, fieldName(typeErr.Field), "A field of the request body has the wrong type.")
	case errors.As(err, &synErr), errors.Is(err, io.ErrUnexpectedEOF):
		return protocol.NewError(protocol.CodeAPIBadRequest, "", "Request body is not valid JSON.")
	}
	// encoding/json has no type for an unknown field: its text is
	// `json: unknown field "name"`.
	if rest, ok := strings.CutPrefix(err.Error(), "json: unknown field "); ok {
		if name, uerr := strconv.Unquote(rest); uerr == nil {
			return protocol.NewError(protocol.CodeAPIBadRequest, fieldName(name), "Request body has a field that is not accepted.")
		}
	}
	return protocol.NewError(protocol.CodeAPIBadRequest, "", "Request body is not valid JSON.")
}

// fieldName makes a client-supplied field name safe to echo: printable, short.
func fieldName(s string) string {
	if len(s) > maxFieldName {
		s = s[:maxFieldName]
	}
	for _, r := range s {
		if r < 0x20 || r == 0x7f || r == 0xFFFD {
			return ""
		}
	}
	return s
}
