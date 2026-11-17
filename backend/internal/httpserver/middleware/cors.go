package middleware

import (
	"fmt"
	"net/http"
	"strings"
)

const (
	apiPrefix = "/api/v1/"
	aiPrefix  = "/api/v1/ai/"

	corsExpose       = "RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After, X-Request-Id"
	corsHeaders      = "Authorization, Content-Type, X-Request-Id"
	corsHeadersAI    = corsHeaders + ", X-Aedes-BYOK-Base-URL, X-Aedes-BYOK-Key"
	corsMethods      = "GET, POST, PUT, PATCH, DELETE, OPTIONS"
	corsMethodsAI    = "GET, POST, OPTIONS"
	corsPreflightAge = "600"
)

// CORS answers cross-origin requests on /api/v1/* only, for the configured
// origins (http.cors.origins): exact match, never "*" (refused as a
// configuration error), never credentials (bearer tokens, not cookies:
// Access-Control-Allow-Credentials is always false). AI routes allow GET, POST
// and the BYOK headers ([03] 4.1); other routes allow the usual verbs without
// the BYOK headers.
//
// A preflight (OPTIONS with Access-Control-Request-Method) is answered here
// with 204; for an origin that is not allowed the 204 carries no CORS headers,
// so the browser refuses the real request. Other paths are untouched. With an
// empty list nothing is added and preflights still get the bare 204.
func CORS(origins []string) (func(http.Handler) http.Handler, error) {
	for i, o := range origins {
		if strings.TrimSpace(o) == "*" {
			return nil, fmt.Errorf("cors: origin #%d: wildcard is not allowed", i)
		}
	}
	norm, err := NormalizeOrigins(origins)
	if err != nil {
		return nil, fmt.Errorf("cors: %w", err)
	}
	allowed := make(map[string]struct{}, len(norm))
	for _, o := range norm {
		allowed[o] = struct{}{}
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !strings.HasPrefix(r.URL.Path, apiPrefix) {
				next.ServeHTTP(w, r)
				return
			}
			h := w.Header()
			h.Add("Vary", "Origin")
			preflight := r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != ""
			if preflight {
				h.Add("Vary", "Access-Control-Request-Method")
				h.Add("Vary", "Access-Control-Request-Headers")
			}
			origin := r.Header.Get("Origin")
			ok := false
			if origin != "" {
				if o, err := normalizeOrigin(origin); err == nil {
					_, ok = allowed[o]
					origin = o
				}
			}
			if ok {
				ai := strings.HasPrefix(r.URL.Path, aiPrefix)
				h.Set("Access-Control-Allow-Origin", origin)
				h.Set("Access-Control-Allow-Credentials", "false")
				if preflight {
					if ai {
						h.Set("Access-Control-Allow-Methods", corsMethodsAI)
						h.Set("Access-Control-Allow-Headers", corsHeadersAI)
					} else {
						h.Set("Access-Control-Allow-Methods", corsMethods)
						h.Set("Access-Control-Allow-Headers", corsHeaders)
					}
					h.Set("Access-Control-Max-Age", corsPreflightAge)
				} else {
					h.Set("Access-Control-Expose-Headers", corsExpose)
				}
			}
			if preflight {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			next.ServeHTTP(w, r)
		})
	}, nil
}
