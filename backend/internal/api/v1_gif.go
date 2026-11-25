package api

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"

	"github.com/E2BRAdvisory/aedes/backend/internal/gif"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The GIF search proxy of [04]: GET /api/v1/gif/search and GET /api/v1/gif/trending (Fix 9: the
// KLIPY key stays on the server). The work is in internal/gif; this file is the REST face.

// Paths of the GIF routes.
const (
	GIFSearchPath   = "/api/v1/gif/search"
	GIFTrendingPath = "/api/v1/gif/trending"
)

// GIFOptions are the collaborators of RegisterGIF. Every field is required.
type GIFOptions struct {
	// Provider is the proxy (a *gif.Client) or gif.Disabled{} when gif.enabled is false: every
	// request then answers 503 gif.disabled.
	Provider gif.Provider
	// RoomSession is RoomSession.Middleware(auth.ScopeGIF): the Bearer apiToken with scope gif and
	// live membership. It is the first gate: an unauthenticated caller learns nothing, not even
	// whether the feature is on.
	RoomSession Middleware
	// RateLimit is the rate class `gif` ([01] 4.5), the last gate before the handler.
	RateLimit Middleware
	// DefaultLimit is gif.limit, the page size when the request has no `limit` (1..gif.LimitMax).
	DefaultLimit int
	// Logger receives unexpected failures; nil means slog.Default.
	Logger *slog.Logger
}

// GifResults is schema GifResults of [04]: the results trimmed to media on the GIF CDN allow-list,
// the next page (null on the last one) and the attribution the UI must show.
type GifResults struct {
	Results     []gif.Item `json:"results"`
	NextPage    *int       `json:"next_page"`
	Attribution string     `json:"attribution"`
}

type gifAPI struct {
	GIFOptions
}

// RegisterGIF mounts the two routes on rt.GIF behind, in this order, the room session, the
// feature switch (gif.disabled) and the rate class. A missing collaborator is an error: a route
// registered without its gates would be open.
func RegisterGIF(rt *Router, o GIFOptions) error {
	switch {
	case rt == nil:
		return errors.New("api: gif: a router is required")
	case o.Provider == nil:
		return errors.New("api: gif: Provider is required (gif.Disabled{} when the feature is off)")
	case o.RoomSession == nil:
		return errors.New("api: gif: RoomSession (apiToken scope gif) is required")
	case o.RateLimit == nil:
		return errors.New("api: gif: RateLimit (rate class gif) is required")
	case o.DefaultLimit < 1 || o.DefaultLimit > gif.LimitMax:
		return fmt.Errorf("api: gif: DefaultLimit must be 1..%d", gif.LimitMax)
	}
	if o.Logger == nil {
		o.Logger = slog.Default()
	}
	g := &gifAPI{o}
	r := rt.GIF.With(o.RoomSession, g.enabledGate, o.RateLimit)
	r.Get(GIFSearchPath, g.search)
	r.Get(GIFTrendingPath, g.trending)
	return nil
}

// enabledGate answers 503 gif.disabled while the feature is off.
func (g *gifAPI) enabledGate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !g.Provider.Enabled() {
			WriteError(w, r, protocol.CodeGIFDisabled, "GIF search is disabled.", nil)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (g *gifAPI) search(w http.ResponseWriter, r *http.Request) {
	q, ok := g.parse(w, r, true)
	if !ok {
		return
	}
	res, err := g.Provider.Search(r.Context(), q)
	g.reply(w, r, res, err)
}

func (g *gifAPI) trending(w http.ResponseWriter, r *http.Request) {
	q, ok := g.parse(w, r, false)
	if !ok {
		return
	}
	res, err := g.Provider.Trending(r.Context(), q)
	g.reply(w, r, res, err)
}

// parse reads the query parameters; a malformed or out-of-bounds one is 400 api.bad_request with
// details.field. The bounds are the ones of gif.Query.Normalize.
func (g *gifAPI) parse(w http.ResponseWriter, r *http.Request, search bool) (gif.Query, bool) {
	v := r.URL.Query()
	q := gif.Query{Locale: v.Get("locale"), Limit: g.DefaultLimit, Page: 1}
	if search {
		q.Text = v.Get("q")
	}
	for _, p := range []struct {
		name string
		dst  *int
	}{{"limit", &q.Limit}, {"page", &q.Page}} {
		raw := v.Get(p.name)
		if raw == "" {
			continue
		}
		n, err := strconv.Atoi(raw)
		if err != nil {
			g.badParam(w, r, p.name)
			return q, false
		}
		*p.dst = n
	}
	if err := q.Normalize(search); err != nil {
		var qe *gif.QueryError
		field := "q"
		if errors.As(err, &qe) {
			field = qe.Field
		}
		g.badParam(w, r, field)
		return q, false
	}
	return q, true
}

func (g *gifAPI) badParam(w http.ResponseWriter, r *http.Request, field string) {
	WriteError(w, r, protocol.CodeAPIBadRequest, "Invalid "+field+".", map[string]any{"field": field})
}

// reply writes the results, or maps the failure to the registry: gif.disabled, gif.upstream_error
// (502, with no upstream text: the client has already logged the class), api.bad_request for a
// query the provider refused, anything else internal.
func (g *gifAPI) reply(w http.ResponseWriter, r *http.Request, res gif.Results, err error) {
	var (
		ue *gif.UpstreamError
		qe *gif.QueryError
	)
	switch {
	case err == nil:
		items := res.Items
		if items == nil {
			items = []gif.Item{}
		}
		writeJSON(w, r, GifResults{Results: items, NextPage: res.NextPage, Attribution: gif.Attribution})
	case errors.Is(err, gif.ErrDisabled):
		WriteError(w, r, protocol.CodeGIFDisabled, "GIF search is disabled.", nil)
	case errors.As(err, &qe):
		g.badParam(w, r, qe.Field)
	case errors.As(err, &ue):
		WriteError(w, r, protocol.CodeGIFUpstreamError, "The GIF provider is unavailable.", nil)
	default:
		logging.FromContext(r.Context(), g.Logger).ErrorContext(r.Context(), "gif: unexpected failure",
			logging.ErrCode(protocol.CodeInternal), slog.String("error_type", fmt.Sprintf("%T", err)))
		WriteError(w, r, protocol.CodeInternal, "", nil)
	}
}
