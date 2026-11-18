package web

import (
	"bytes"
	"html/template"
	"net/http"
	"strconv"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// maintenanceRetryAfter is the Retry-After (seconds) of the maintenance answer.
const maintenanceRetryAfter = 120

// maintenanceTpl is the whole maintenance document: static, no script, no external resource (the
// bundle is not needed to render it). The only dynamic value is the product name, escaped by
// html/template. Style is inline: style-src allows it, script-src never does.
var maintenanceTpl = template.Must(template.New("maintenance").Parse(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>{{.Name}} - back soon</title>
<style>
html{color-scheme:dark light}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font:16px/1.5 system-ui,sans-serif;background:#11130f;color:#e8e6df}
main{max-width:28rem;padding:2rem;border:1px solid #3a3d33;border-radius:8px}
h1{margin:0 0 .5rem;font-size:1.4rem;font-weight:600}
p{margin:0;color:#b9b6aa}
@media (prefers-color-scheme:light){body{background:#f6f4ee;color:#23251e}main{border-color:#cfcbbd}p{color:#55564b}}
</style>
</head>
<body>
<main>
<h1>{{.Name}} is being serviced</h1>
<p>Meetings are paused for a short maintenance window. Nothing is lost on your side: try again in a couple of minutes.</p>
</main>
</body>
</html>
`))

// maintenanceBody renders the maintenance document for a product name (it is tiny: no cache).
func maintenanceBody(name string) []byte {
	if name == "" {
		name = "Aedes"
	}
	var buf bytes.Buffer
	if err := maintenanceTpl.Execute(&buf, struct{ Name string }{name}); err != nil { // cannot fail: plain string
		return []byte("<!doctype html><title>Maintenance</title><p>Back soon.")
	}
	return buf.Bytes()
}

// ServeMaintenance answers 503 with the static maintenance page whatever the method and path, with
// Retry-After and Cache-Control: no-store. The security headers are those of the global middleware
// chain; the page needs no script and no asset. HEAD gets the headers only.
func (h *Handler) ServeMaintenance(w http.ResponseWriter, r *http.Request) {
	var cfg *config.Config
	if h.config != nil {
		cfg = h.config()
	}
	name := ""
	if cfg != nil {
		name = cfg.Brand.App.Name
	}
	body := maintenanceBody(name)
	hdr := w.Header()
	hdr.Set("Content-Type", "text/html; charset=utf-8")
	hdr.Set("Cache-Control", "no-store")
	hdr.Set("Retry-After", strconv.Itoa(maintenanceRetryAfter))
	hdr.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusServiceUnavailable)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
}
