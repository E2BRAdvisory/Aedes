package api

import (
	"bytes"
	_ "embed"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/E2BRAdvisory/aedes/backend/internal/api/docsui"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The OpenAPI document is a committed copy of docs/architecture/
// 04-REST-API-AND-INTEGRATIONS.yaml (D-07). `go generate` refreshes it when
// AEDES_SPEC_DIR points at the spec folder and does nothing otherwise (D-08);
// a test compares the copy with the original under the same variable.
//
//go:generate go run ./internal/specsync/cmd -out openapi.yaml

//go:embed openapi.yaml
var openAPISpec []byte

// OpenAPI returns a copy of the embedded OpenAPI document.
func OpenAPI() []byte { return append([]byte(nil), openAPISpec...) }

func mountDocs(r chi.Router) {
	both := func(path string, h http.HandlerFunc) {
		r.Method(http.MethodGet, path, h)
		r.Method(http.MethodHead, path, h)
	}
	both("/api/v1/openapi.yaml", serveSpec)
	both("/api/v1/docs", serveDocs(""))
	both("/api/v1/docs/", serveDocs(""))
	both("/api/v1/docs/{asset}", func(w http.ResponseWriter, r *http.Request) {
		serveDocs(chi.URLParam(r, "asset"))(w, r)
	})
}

func serveSpec(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "application/yaml; charset=utf-8")
	h.Set("Cache-Control", "no-cache")
	http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(openAPISpec))
}

func serveDocs(asset string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !docsui.Serve(w, r, asset) {
			WriteError(w, r, protocol.CodeAPINotFound, "Not found.", nil)
		}
	}
}
