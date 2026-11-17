package backend_test

// The REST error body is written from two places that cannot import each other
// (api.WriteError, and middleware.WriteError for the middleware that answers on
// its own: recover, ip allow-list, rate limit; depguard, [01] 2.5). This test, in
// the one place that sees both, keeps the two bodies identical, legacy routes
// (deprecated `error` mirror) included.

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/httpserver/middleware"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

func TestErrorBodyParityBetweenAPIAndMiddleware(t *testing.T) {
	cases := []struct {
		code protocol.ErrorCode
		msg  string
	}{
		{protocol.CodeInternal, "internal error"},
		{protocol.CodeAuthIPNotAllowed, "Access from this address is not allowed."},
		{protocol.CodeRateLimited, "Too many requests, please slow down."},
		{protocol.CodeAuthUnauthorized, "Authentication is required."},
	}
	paths := []string{"/api/v1/x", "/api/v1/stats", "/api/v1/token", "/api/v1/meetings", "/api/v1/meeting", "/api/v1/join", "/api/v1/activeRooms"}
	for _, path := range paths {
		for _, tc := range cases {
			t.Run(path+"/"+string(tc.code), func(t *testing.T) {
				newReq := func() *http.Request {
					r := httptest.NewRequest(http.MethodGet, path, nil)
					return r.WithContext(logging.WithRequestID(r.Context(), "0193a1f2-aa01-7b2a-9f00-1a2b3c4d5e6f"))
				}
				a, m := httptest.NewRecorder(), httptest.NewRecorder()
				api.WriteError(a, newReq(), tc.code, tc.msg, nil)
				middleware.WriteError(m, newReq(), api.StatusOf(tc.code), tc.code, tc.msg)

				if a.Code != m.Code {
					t.Fatalf("status: api %d, middleware %d", a.Code, m.Code)
				}
				for _, h := range []string{"Content-Type", "Cache-Control", "X-Content-Type-Options", "WWW-Authenticate"} {
					if a.Header().Get(h) != m.Header().Get(h) {
						t.Errorf("header %s: api %q, middleware %q", h, a.Header().Get(h), m.Header().Get(h))
					}
				}
				var ab, mb map[string]any
				if err := json.Unmarshal(a.Body.Bytes(), &ab); err != nil {
					t.Fatal(err)
				}
				if err := json.Unmarshal(m.Body.Bytes(), &mb); err != nil {
					t.Fatal(err)
				}
				if len(ab) != len(mb) {
					t.Fatalf("bodies differ: api %v, middleware %v", ab, mb)
				}
				for k, v := range ab {
					if mb[k] != v {
						t.Errorf("field %s: api %v, middleware %v", k, v, mb[k])
					}
				}
				if _, legacy := ab["error"]; legacy != logging.IsLegacyAPIPath(path) {
					t.Errorf("`error` mirror = %v on %s", legacy, path)
				}
			})
		}
	}
}
