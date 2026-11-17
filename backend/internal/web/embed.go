// Package web serves the single-page application embedded in the binary: static assets with the right cache
// headers and precompressed variants, the SPA shell for the application routes, a real 404 for everything else,
// the per-request brand injection into index.html, robots.txt and sitemap.xml.
//
// Wiring (P1-T21): build one *Handler with New and mount it as the catch-all of the router, after the API, the
// WebSocket and the page handlers of internal/api. The handler never touches the room state and holds no secret.
// The served HTML contains no inline script (the only inline block is the non-executable JSON-LD data), so the
// Content-Security-Policy of the security middleware needs no nonce or hash for it: the middleware wraps this handler
// like any other one and sets the CSP header itself.
//
// The bundle comes from //go:embed all:dist. backend/internal/web/dist is not committed (only .keep): with an
// empty bundle the handler serves a placeholder page, so build, tests and lints work without a frontend build.
// AEDES_WEB_DEV_DIR (see DevDirFromEnv) serves a directory from disk instead, without any caching.
package web

import (
	"embed"
	"io/fs"
	"os"
)

//go:embed all:dist
var distFS embed.FS

// DevDirEnv is the environment variable that makes the server read the bundle from a directory on disk.
const DevDirEnv = "AEDES_WEB_DEV_DIR"

// EmbeddedFS returns the bundle compiled into the binary, rooted at its dist directory. It always succeeds; a bundle
// built without a frontend only holds the .keep placeholder.
func EmbeddedFS() fs.FS {
	sub, err := fs.Sub(distFS, "dist")
	if err != nil {
		// Unreachable: "dist" is a fixed, valid, embedded directory.
		panic("web: embedded dist missing: " + err.Error())
	}
	return sub
}

// DevDirFromEnv returns the value of AEDES_WEB_DEV_DIR through getenv (os.Getenv when nil), or "".
func DevDirFromEnv(getenv func(string) string) string {
	if getenv == nil {
		getenv = os.Getenv
	}
	return getenv(DevDirEnv)
}

// emptyFS is the bundle used when the dev directory cannot be opened: every name is missing (placeholder page).
type emptyFS struct{}

func (emptyFS) Open(string) (fs.File, error) { return nil, fs.ErrNotExist }

// openDevFS roots dir with os.Root, so symlinks and ".." cannot lead outside it. The returned closer releases the root.
func openDevFS(dir string) (fs.FS, func() error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return emptyFS{}, func() error { return nil }
	}
	return root.FS(), root.Close
}
