// Package docsui embeds the self-hosted API documentation UI served at
// /api/v1/docs (D-06): a pinned Redoc standalone bundle (redoc 3.1.0, MIT, see
// LICENSE.redoc) plus a two-line page and an init script. Nothing is loaded
// from a CDN and nothing is inline, so the page works under the CSP of
// [01] 4.6 (script-src 'self'). The bundle is embedded gzip-compressed
// (see gen/main.go) and served as is to clients that accept gzip, inflated
// once for the others.
package docsui

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed index.html init.js redoc.standalone.js.gz LICENSE.redoc
var files embed.FS

// Version is the pinned Redoc release.
const Version = "3.1.0"

// BundleSHA256 is the SHA-256 of the uncompressed bundle, as shipped in the
// npm package redoc@3.1.0 (bundles/redoc.standalone.js).
const BundleSHA256 = "d99813b04c68d5f80585c2f1319ed16b16dca2a84f32cf1b5e105a713567562b"

type asset struct {
	ctype string
	plain func() []byte // identity representation
	gz    []byte        // gzip representation, nil when there is none
	etag  string        // of the identity representation
}

func etagOf(b []byte, suffix string) string {
	sum := sha256.Sum256(b)
	return `"` + hex.EncodeToString(sum[:8]) + suffix + `"`
}

func mustRead(name string) []byte {
	b, err := files.ReadFile(name)
	if err != nil {
		panic("docsui: " + err.Error()) // embedded at build time: cannot happen
	}
	return b
}

func static(name, ctype string) asset {
	b := mustRead(name)
	return asset{ctype: ctype, plain: func() []byte { return b }, etag: etagOf(b, "")}
}

var assets = func() map[string]asset {
	gz := mustRead("redoc.standalone.js.gz")
	var (
		once  sync.Once
		plain []byte
	)
	bundle := asset{
		ctype: "text/javascript; charset=utf-8",
		gz:    gz,
		etag:  `"` + BundleSHA256[:16] + `"`,
		plain: func() []byte {
			once.Do(func() {
				zr, err := gzip.NewReader(bytes.NewReader(gz))
				if err == nil {
					plain, err = io.ReadAll(zr)
				}
				if err != nil {
					panic("docsui: " + err.Error()) // embedded at build time: cannot happen
				}
			})
			return plain
		},
	}
	return map[string]asset{
		"":                    static("index.html", "text/html; charset=utf-8"),
		"redoc.standalone.js": bundle,
		"init.js":             static("init.js", "text/javascript; charset=utf-8"),
		"LICENSE.redoc":       static("LICENSE.redoc", "text/plain; charset=utf-8"),
	}
}()

// acceptsGzip reports whether an Accept-Encoding header allows gzip (q > 0).
func acceptsGzip(h string) bool {
	for _, part := range strings.Split(h, ",") {
		tok, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		if !strings.EqualFold(strings.TrimSpace(tok), "gzip") {
			continue
		}
		params = strings.ReplaceAll(strings.ToLower(params), " ", "")
		if q, ok := strings.CutPrefix(params, "q="); ok {
			if f := strings.TrimRight(q, "0."); f == "" {
				return false
			}
		}
		return true
	}
	return false
}

// Serve answers GET and HEAD for the docs page (name "") or one of its
// assets; it reports false when name is not one of them.
func Serve(w http.ResponseWriter, r *http.Request, name string) bool {
	a, ok := assets[strings.TrimPrefix(name, "/")]
	if !ok {
		return false
	}
	h := w.Header()
	h.Set("Content-Type", a.ctype)
	// The page can change with the binary; the pinned assets are revalidated by ETag.
	h.Set("Cache-Control", "no-cache")
	body, etag := a.plain, a.etag
	var data []byte
	if a.gz != nil {
		h.Add("Vary", "Accept-Encoding")
		if acceptsGzip(r.Header.Get("Accept-Encoding")) {
			h.Set("Content-Encoding", "gzip")
			// ServeContent leaves Content-Length alone for an encoded body.
			h.Set("Content-Length", strconv.Itoa(len(a.gz)))
			data, etag = a.gz, strings.TrimSuffix(a.etag, `"`)+`-gzip"`
		}
	}
	if data == nil {
		data = body()
	}
	h.Set("ETag", etag)
	// ServeContent handles HEAD, If-None-Match and Content-Length.
	http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(data))
	return true
}
