// Package giftest is a stand-in for the KLIPY API, for the tests of internal/gif, internal/api
// and cmd/server. The client never talks to any host but gif.Host, so the fake does not listen
// on that name: Transport() routes whatever the client sends to a local httptest server, and
// fails the test when the request is not for gif.Host over https.
package giftest

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"sync"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/gif"
)

// Request is what the fake saw of one upstream request.
type Request struct {
	Method string
	Path   string // the escaped path as sent: it carries the key
	Query  url.Values
	Header http.Header
}

// Fake is the fake upstream. The zero handler answers an empty page.
type Fake struct {
	t   testing.TB
	srv *httptest.Server
	tr  *http.Transport // carries the redirected requests; closed with the test

	mu      sync.Mutex
	reqs    []Request
	handler http.HandlerFunc
}

// New starts the fake; it stops with the test.
func New(t testing.TB) *Fake {
	t.Helper()
	f := &Fake{t: t, tr: &http.Transport{Proxy: nil}}
	f.srv = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(func() {
		f.tr.CloseIdleConnections()
		f.srv.Close()
	})
	return f
}

func (f *Fake) serve(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.reqs = append(f.reqs, Request{Method: r.Method, Path: r.URL.EscapedPath(), Query: r.URL.Query(), Header: r.Header.Clone()})
	h := f.handler
	f.mu.Unlock()
	if h == nil {
		Respond(w, Page{})
		return
	}
	h(w, r)
}

// SetHandler replaces the answer of the fake.
func (f *Fake) SetHandler(h http.HandlerFunc) {
	f.mu.Lock()
	f.handler = h
	f.mu.Unlock()
}

// SetPage makes the fake answer 200 with page.
func (f *Fake) SetPage(p Page) {
	f.SetHandler(func(w http.ResponseWriter, _ *http.Request) { Respond(w, p) })
}

// Requests returns the requests seen so far.
func (f *Fake) Requests() []Request {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]Request(nil), f.reqs...)
}

// Count is the number of requests seen so far.
func (f *Fake) Count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.reqs)
}

// Transport is the http.RoundTripper to inject as gif.Options.Transport.
func (f *Fake) Transport() http.RoundTripper { return transport{f} }

type transport struct{ f *Fake }

func (tr transport) RoundTrip(req *http.Request) (*http.Response, error) {
	f := tr.f
	if req.URL.Scheme != "https" || req.URL.Host != gif.Host {
		f.t.Errorf("giftest: request to %s://%s: the client must only talk to https://%s", req.URL.Scheme, req.URL.Host, gif.Host)
	}
	out := req.Clone(req.Context())
	srv, err := url.Parse(f.srv.URL)
	if err != nil {
		return nil, err
	}
	out.URL.Scheme, out.URL.Host = srv.Scheme, srv.Host
	out.Host = gif.Host
	return f.tr.RoundTrip(out)
}

// Item is one result of a Page.
type Item struct {
	ID      any // a number or a string
	Title   string
	GIF     string // URL of the md GIF
	Preview string // URL of the sm GIF
	MP4     string // URL of the md MP4; empty: none
	Width   int
	Height  int
	// Ad makes the item an advertisement: type "ad" and a content that is HTML (the rest is not
	// written). The proxy must never let one through.
	Ad bool
}

// Page is one answer of KLIPY, in the shape that gif.Client reads (docs.klipy.com).
type Page struct {
	Items   []Item
	HasNext bool
}

// JSON is the body of the answer.
func (p Page) JSON() []byte {
	items := make([]map[string]any, 0, len(p.Items))
	for _, it := range p.Items {
		if it.Ad {
			items = append(items, map[string]any{
				"id": it.ID, "type": "ad", "content": "<div onclick=\"alert(1)\"><script>alert(1)</script></div>",
			})
			continue
		}
		file := func(url string) map[string]any {
			return map[string]any{"url": url, "width": it.Width, "height": it.Height, "size": 1234}
		}
		md := map[string]any{"gif": file(it.GIF), "webp": file(it.GIF + ".webp")}
		if it.MP4 != "" {
			md["mp4"] = file(it.MP4)
		}
		items = append(items, map[string]any{
			"id": it.ID, "slug": "slug-" + fmt.Sprint(it.ID), "title": it.Title, "type": "gif",
			"file": map[string]any{
				"md": md,
				"sm": map[string]any{"gif": file(it.Preview)},
			},
		})
	}
	b, err := json.Marshal(map[string]any{"result": true, "data": map[string]any{
		"data": items, "current_page": 1, "per_page": len(items), "has_next": p.HasNext,
	}})
	if err != nil {
		panic("giftest: " + err.Error())
	}
	return b
}

// Respond writes page as a 200 JSON answer.
func Respond(w http.ResponseWriter, p Page) {
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write(p.JSON())
}

// Items makes n results on the CDN host cdn, numbered from 1, titled "GIF <n>".
func Items(cdn string, n int) []Item {
	out := make([]Item, 0, n)
	for i := 1; i <= n; i++ {
		s := strconv.Itoa(i)
		out = append(out, Item{
			ID: i, Title: "GIF " + s, Width: 480, Height: 270,
			GIF: "https://" + cdn + "/ii/" + s + "/g.gif", Preview: "https://" + cdn + "/ii/" + s + "/s.gif", MP4: "https://" + cdn + "/ii/" + s + "/g.mp4",
		})
	}
	return out
}
