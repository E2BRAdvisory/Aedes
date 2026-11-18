package web

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"html/template"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Options configures a Handler. The zero value serves the embedded bundle with the default configuration.
type Options struct {
	// FS is the bundle root. Nil means DevDir when set, else EmbeddedFS().
	FS fs.FS
	// DevDir serves the bundle from this directory on disk (AEDES_WEB_DEV_DIR). Nothing is cached in this mode.
	DevDir string
	// Config returns the current configuration (config.Live.Config). Rendered pages are cached per returned pointer,
	// so a reload that swaps the Config is picked up on the next request. Nil means config.Default().
	Config func() *config.Config
	// Maintenance, when it returns true, answers every request with a 503 (hook for the maintenance page, P6-T11).
	Maintenance func() bool
}

// appRoutes are the exact application routes that get the SPA shell; /join/{roomId} is handled separately.
// All their first segments are in the reserved list of protocol.ReservedRoomIDs, so no room id can shadow them.
var appRoutes = map[string]bool{
	"/": true, "/newcall": true, "/join": true, "/login": true, "/logged": true, "/activeRooms": true,
	"/customizeRoom": true, "/icetest": true, "/privacy": true, "/about": true, "/widget": true, "/maker": true,
}

const (
	// compressMinBytes is the size below which on-the-fly gzip is not worth it.
	compressMinBytes = 1024
	immutableCache   = "public, max-age=31536000, immutable"
	revalidateCache  = "no-cache"
	mattermostPrefix = "/mattermost/"
)

const placeholderHTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Aedes</title></head>` +
	`<body><p>The Aedes frontend bundle is not built. Run <code>yarn --cwd frontend build</code>.</p></body></html>`

// Handler serves the SPA. It is safe for concurrent use. Call Close when it was built with DevDir.
//
// Mounting: the handler does its own path validation and expects the raw request path. Do not put a path-cleaning
// router in front of it: a http.ServeMux that redirects on "//" or ".." would turn the 404 of such paths into a 301.
type Handler struct {
	fsys    fs.FS
	dev     bool
	config  func() *config.Config
	maint   func() bool
	closeFS func() error

	assets sync.Map // name -> *asset (embedded bundle only)

	tplOnce sync.Once
	tpl     *template.Template // nil when index.html is missing or does not parse

	mu    sync.Mutex
	gen   *config.Config
	pages map[string]*page
}

// asset is one file of the bundle held in memory.
type asset struct {
	data  []byte
	etag  string
	ctype string

	gzOnce sync.Once
	gz     []byte
}

// page is one rendered HTML document with its gzip form.
type page struct {
	html []byte
	gz   []byte
}

// Close releases the dev directory root, if any. It is a no-op for the embedded bundle.
func (h *Handler) Close() error {
	if h.closeFS == nil {
		return nil
	}
	return h.closeFS()
}

// New builds a Handler.
func New(opts Options) *Handler {
	h := &Handler{config: opts.Config, maint: opts.Maintenance, fsys: opts.FS}
	if h.fsys == nil {
		if opts.DevDir != "" {
			h.fsys, h.closeFS = openDevFS(opts.DevDir)
			h.dev = true
		} else {
			h.fsys = EmbeddedFS()
		}
	}
	if opts.DevDir != "" && opts.FS == nil {
		h.dev = true
	}
	if h.config == nil {
		def := config.Default()
		h.config = func() *config.Config { return def }
	}
	return h
}

// ServeHTTP implements http.Handler.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if h.maint != nil && h.maint() {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Retry-After", "120")
		http.Error(w, "service unavailable", http.StatusServiceUnavailable)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	cfg := h.config()
	p := r.URL.Path
	if !cleanPath(p) {
		h.notFound(w, r, cfg)
		return
	}
	switch p {
	case "/robots.txt":
		h.serveRobots(w, r, cfg)
		return
	case "/sitemap.xml":
		h.serveSitemap(w, r, cfg)
		return
	}
	trimmed := p
	if len(trimmed) > 1 && strings.HasSuffix(trimmed, "/") {
		trimmed = strings.TrimSuffix(trimmed, "/")
	}
	if appRoutes[trimmed] {
		h.servePage(w, r, cfg, http.StatusOK, trimmed)
		return
	}
	if id, ok := strings.CutPrefix(trimmed, "/join/"); ok {
		// One segment, a valid room id, not a reserved word (IsMainRoomID covers both); anything else is a 404.
		if protocol.IsMainRoomID(id) {
			h.servePage(w, r, cfg, http.StatusOK, kindJoin)
			return
		}
		h.notFound(w, r, cfg)
		return
	}
	name := strings.TrimPrefix(p, "/")
	if rest, ok := strings.CutPrefix(p, mattermostPrefix); ok {
		// Static alias: /mattermost/<file> is read from <bundle>/mattermost/<file>. The join route
		// (/mattermost/join/*) belongs to internal/api and is mounted before this handler.
		name = "mattermost/" + rest
	}
	if h.serveAsset(w, r, cfg, name) {
		return
	}
	h.notFound(w, r, cfg)
}

// cleanPath accepts only canonical absolute paths: no NUL, backslash, empty, "." or ".." segment (so no double
// slash either) and no hidden file or directory. A single trailing slash is allowed.
func cleanPath(p string) bool {
	if p == "" || p[0] != '/' || strings.ContainsAny(p, "\x00\\") {
		return false
	}
	if p == "/" {
		return true
	}
	segs := strings.Split(strings.TrimSuffix(p[1:], "/"), "/")
	for _, s := range segs {
		if s == "" || s[0] == '.' {
			return false
		}
	}
	return true
}

// servePage renders (cached) and writes the SPA shell with the given status.
func (h *Handler) servePage(w http.ResponseWriter, r *http.Request, cfg *config.Config, status int, kind string) {
	pg := h.renderPage(cfg, kind)
	hdr := w.Header()
	hdr.Set("Content-Type", "text/html; charset=utf-8")
	hdr.Set("Cache-Control", "no-store")
	hdr.Add("Vary", "Accept-Encoding")
	body := pg.html
	if cfg.HTTP.Compression && acceptsEncoding(r, "gzip") && len(pg.gz) > 0 {
		hdr.Set("Content-Encoding", "gzip")
		body = pg.gz
	}
	hdr.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
}

// notFound answers a real 404 carrying the SPA shell, whose router renders the NotFound page.
func (h *Handler) notFound(w http.ResponseWriter, r *http.Request, cfg *config.Config) {
	h.servePage(w, r, cfg, http.StatusNotFound, kindNotFound)
}

// writeText writes a small generated text document (robots, sitemap).
func (h *Handler) writeText(w http.ResponseWriter, r *http.Request, ctype string, body []byte) {
	hdr := w.Header()
	hdr.Set("Content-Type", ctype)
	hdr.Set("Cache-Control", "public, max-age=3600")
	hdr.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
}

func (h *Handler) template() *template.Template {
	load := func() *template.Template {
		raw, err := fs.ReadFile(h.fsys, "index.html")
		if err != nil {
			return nil
		}
		t, err := template.New("index.html").Parse(string(raw))
		if err != nil {
			return nil
		}
		return t
	}
	if h.dev {
		return load()
	}
	h.tplOnce.Do(func() { h.tpl = load() })
	return h.tpl
}

// renderPage returns the page of a kind for the given configuration, rendering it once per config generation.
func (h *Handler) renderPage(cfg *config.Config, kind string) *page {
	if !h.dev {
		h.mu.Lock()
		if h.gen != cfg {
			h.gen, h.pages = cfg, map[string]*page{}
		}
		if pg, ok := h.pages[kind]; ok {
			h.mu.Unlock()
			return pg
		}
		h.mu.Unlock()
	}
	var raw []byte
	if tpl := h.template(); tpl != nil {
		if out, err := renderIndex(tpl, cfg, kind); err == nil {
			raw = out
		}
	}
	if raw == nil {
		raw = []byte(placeholderHTML)
	}
	pg := &page{html: raw, gz: gzipBytes(raw)}
	if !h.dev {
		h.mu.Lock()
		if h.gen == cfg {
			h.pages[kind] = pg
		}
		h.mu.Unlock()
	}
	return pg
}

func gzipBytes(b []byte) []byte {
	var buf bytes.Buffer
	zw, err := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if err != nil {
		return nil
	}
	if _, err := zw.Write(b); err != nil {
		return nil
	}
	if err := zw.Close(); err != nil {
		return nil
	}
	return buf.Bytes()
}

// load returns a regular file of the bundle. Names are validated by the caller (cleanPath); fs.ValidPath is the
// second line of defence. Only existing files are cached, so unknown names cannot grow the cache.
func (h *Handler) load(name string) (*asset, bool) {
	if !fs.ValidPath(name) || name == "." {
		return nil, false
	}
	if !h.dev {
		if v, ok := h.assets.Load(name); ok {
			a, _ := v.(*asset)
			return a, a != nil
		}
	}
	st, err := fs.Stat(h.fsys, name)
	if err != nil || !st.Mode().IsRegular() {
		return nil, false
	}
	data, err := fs.ReadFile(h.fsys, name)
	if err != nil {
		return nil, false
	}
	sum := sha256.Sum256(data)
	a := &asset{data: data, etag: `"` + hex.EncodeToString(sum[:8]) + `"`, ctype: contentType(name)}
	if !h.dev {
		v, _ := h.assets.LoadOrStore(name, a)
		a, _ = v.(*asset)
	}
	return a, true
}

// serveAsset serves one bundle file; it reports false when the name is not servable (the caller answers 404).
func (h *Handler) serveAsset(w http.ResponseWriter, r *http.Request, cfg *config.Config, name string) bool {
	base := path.Base(name)
	switch {
	case name == "" || strings.HasSuffix(name, "/"),
		name == "index.html", // the template, rendered only through the app routes
		strings.HasSuffix(base, ".br"), strings.HasSuffix(base, ".gz"):
		return false
	}
	a, ok := h.load(name)
	if !ok {
		return false
	}
	hdr := w.Header()
	hdr.Set("Content-Type", a.ctype)
	if strings.HasPrefix(name, "assets/") {
		hdr.Set("Cache-Control", immutableCache)
	} else {
		hdr.Set("Cache-Control", revalidateCache)
	}
	body, etag := a.data, a.etag
	if isCompressible(a.ctype) {
		hdr.Add("Vary", "Accept-Encoding")
		if cfg.HTTP.Compression {
			switch {
			case acceptsEncoding(r, "br") && h.hasSibling(name+".br"):
				body, etag = h.sibling(name+".br"), strings.TrimSuffix(a.etag, `"`)+`-br"`
				hdr.Set("Content-Encoding", "br")
			case acceptsEncoding(r, "gzip") && h.hasSibling(name+".gz"):
				body, etag = h.sibling(name+".gz"), strings.TrimSuffix(a.etag, `"`)+`-gz"`
				hdr.Set("Content-Encoding", "gzip")
			case acceptsEncoding(r, "gzip") && len(a.data) >= compressMinBytes:
				if gz := a.gzipped(); len(gz) > 0 && len(gz) < len(a.data) {
					body, etag = gz, strings.TrimSuffix(a.etag, `"`)+`-gz"`
					hdr.Set("Content-Encoding", "gzip")
				}
			}
		}
	}
	hdr.Set("ETag", etag)
	http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(body))
	return true
}

func (h *Handler) hasSibling(name string) bool { _, ok := h.load(name); return ok }

func (h *Handler) sibling(name string) []byte {
	a, ok := h.load(name)
	if !ok {
		return nil
	}
	return a.data
}

func (a *asset) gzipped() []byte {
	a.gzOnce.Do(func() { a.gz = gzipBytes(a.data) })
	return a.gz
}

// acceptsEncoding reports whether Accept-Encoding allows the coding (q > 0, or a wildcard).
func acceptsEncoding(r *http.Request, coding string) bool {
	best, found := 0.0, false
	for _, part := range strings.Split(strings.Join(r.Header.Values("Accept-Encoding"), ","), ",") {
		name, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		name = strings.ToLower(strings.TrimSpace(name))
		if name != coding && name != "*" {
			continue
		}
		q := 1.0
		if _, v, ok := strings.Cut(strings.ReplaceAll(params, " ", ""), "q="); ok {
			f, err := strconv.ParseFloat(v, 64)
			if err != nil {
				continue
			}
			q = f
		}
		if name == coding || !found {
			best, found = q, true
		}
		if name == coding {
			return q > 0
		}
	}
	return found && best > 0
}

var extTypes = map[string]string{
	".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml",
	".wasm": "application/wasm", ".woff2": "font/woff2", ".woff": "font/woff", ".txt": "text/plain; charset=utf-8",
	".map": "application/json", ".webmanifest": "application/manifest+json", ".mp3": "audio/mpeg",
	".ogg": "audio/ogg", ".wav": "audio/wav", ".png": "image/png", ".webp": "image/webp", ".ico": "image/x-icon",
}

func contentType(name string) string {
	ext := strings.ToLower(path.Ext(name))
	if t, ok := extTypes[ext]; ok {
		return t
	}
	if t := mime.TypeByExtension(ext); t != "" {
		return t
	}
	return "application/octet-stream"
}

func isCompressible(ctype string) bool {
	return strings.HasPrefix(ctype, "text/") || strings.Contains(ctype, "json") ||
		strings.Contains(ctype, "xml") || strings.Contains(ctype, "javascript") || ctype == "application/wasm"
}

// HasAsset reports whether name (a root-relative file name such as "tokens.css", no leading slash) is a bundle file
// that the handler serves as is. api uses it so that the room shortcut never captures a real asset.
func (h *Handler) HasAsset(name string) bool {
	if name == "" || name == "index.html" || !cleanPath("/"+name) {
		return false
	}
	base := path.Base(name)
	if strings.HasSuffix(base, ".br") || strings.HasSuffix(base, ".gz") {
		return false
	}
	_, ok := h.load(name)
	return ok
}
