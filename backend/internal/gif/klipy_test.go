package gif_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/gif"
	"github.com/E2BRAdvisory/aedes/backend/internal/gif/giftest"
)

const (
	gifTestCDN = "cdn.test"
	// gifTestKey is the canary: it must never be found anywhere but in the request path.
	gifTestKey = "CANARY-klipy-key-5d1f9e"
)

// gifTestAllowed is the allow-list of these tests (the real one is protocol.IsGIFMediaURL, injected
// by the caller; this package cannot import protocol).
func gifTestAllowed(u string) bool { return strings.HasPrefix(u, "https://"+gifTestCDN+"/") }

// gifLogs is a goroutine-safe log sink at debug level.
type gifLogs struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *gifLogs) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *gifLogs) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

type gifEnv struct {
	*giftest.Fake
	c    *gif.Client
	logs *gifLogs
	now  *time.Time
}

func gifSetup(t *testing.T, mod func(*gif.Options)) *gifEnv {
	t.Helper()
	f := giftest.New(t)
	logs := &gifLogs{}
	now := time.Date(2026, 11, 25, 12, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	opts := gif.Options{
		Key: config.Secret(gifTestKey), ContentFilter: "high", MediaAllowed: gifTestAllowed,
		Transport: f.Transport(),
		Logger:    slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
		Now:       func() time.Time { mu.Lock(); defer mu.Unlock(); return now },
	}
	if mod != nil {
		mod(&opts)
	}
	c, err := gif.New(opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	e := &gifEnv{Fake: f, c: c, logs: logs, now: &now}
	return e
}

func gifQuery(text string) gif.Query { return gif.Query{Text: text, Limit: 24, Page: 1} }

func TestGifNewRequiresItsDependencies(t *testing.T) {
	ok := gif.Options{Key: "k", ContentFilter: "high", MediaAllowed: gifTestAllowed}
	for _, tc := range []struct {
		name string
		mod  func(*gif.Options)
	}{
		{"no key", func(o *gif.Options) { o.Key = "" }},
		{"no content filter", func(o *gif.Options) { o.ContentFilter = "  " }},
		{"no allow-list", func(o *gif.Options) { o.MediaAllowed = nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := ok
			tc.mod(&o)
			if c, err := gif.New(o); err == nil {
				t.Fatalf("New accepted %s: %v", tc.name, c)
			}
		})
	}
	if _, err := gif.New(ok); err != nil {
		t.Fatalf("a complete configuration is refused: %v", err)
	}
}

func TestGifDisabledProvider(t *testing.T) {
	var p gif.Provider = gif.Disabled{}
	if p.Enabled() {
		t.Fatal("Disabled reports enabled")
	}
	if _, err := p.Search(context.Background(), gifQuery("x")); !errors.Is(err, gif.ErrDisabled) {
		t.Fatalf("Search: %v", err)
	}
	if _, err := p.Trending(context.Background(), gifQuery("")); !errors.Is(err, gif.ErrDisabled) {
		t.Fatalf("Trending: %v", err)
	}
	c := gifSetup(t, nil).c
	if !c.Enabled() {
		t.Fatal("a Client reports disabled")
	}
}

func TestGifRequestShape(t *testing.T) {
	e := gifSetup(t, nil)
	e.SetPage(giftest.Page{Items: giftest.Items(gifTestCDN, 1)})

	if _, err := e.c.Search(context.Background(), gif.Query{Text: "  thumbs   up ", Locale: "pt-BR", Limit: 12, Page: 3}); err != nil {
		t.Fatal(err)
	}
	if _, err := e.c.Trending(context.Background(), gif.Query{Text: "ignored", Limit: 5, Page: 1}); err != nil {
		t.Fatal(err)
	}
	reqs := e.Requests()
	if len(reqs) != 2 {
		t.Fatalf("%d upstream requests, want 2", len(reqs))
	}
	s, tr := reqs[0], reqs[1]
	if s.Method != http.MethodGet || s.Path != "/api/v1/"+gifTestKey+"/gifs/search" {
		t.Errorf("search: %s %s", s.Method, s.Path)
	}
	for k, want := range map[string]string{
		"q": "thumbs up", "page": "3", "per_page": "12", "locale": "br", "content_filter": "high", "customer_id": "aedes",
	} {
		if got := s.Query.Get(k); got != want {
			t.Errorf("search %s = %q, want %q", k, got, want)
		}
	}
	if tr.Path != "/api/v1/"+gifTestKey+"/gifs/trending" {
		t.Errorf("trending path: %s", tr.Path)
	}
	if tr.Query.Has("q") || tr.Query.Has("locale") {
		t.Errorf("trending carries search-only or unset parameters: %v", tr.Query)
	}
	// The operator's policy applies to trending as well (a missing filter would be fail-open).
	if tr.Query.Get("content_filter") != "high" || tr.Query.Get("customer_id") != "aedes" {
		t.Errorf("trending content_filter/customer_id: %v", tr.Query)
	}
	if tr.Query.Get("per_page") != "5" || tr.Query.Get("page") != "1" {
		t.Errorf("trending per_page: %v", tr.Query)
	}
	for _, r := range reqs {
		for k := range r.Query {
			if strings.HasPrefix(k, "ad") {
				t.Errorf("an advertisement parameter is sent: %s", k)
			}
		}
	}
	for _, r := range reqs {
		if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Errorf("credentials in headers: %v", r.Header)
		}
		if r.Header.Get("User-Agent") != "Aedes-GIF-Proxy" {
			t.Errorf("User-Agent: %q", r.Header.Get("User-Agent"))
		}
	}
}

// KLIPY's search refuses a per_page below 8: the proxy asks for 8 and keeps the first `limit`
// results; trending takes any per_page from 1; from 8 up the limit is forwarded unchanged.
func TestGifPerPageMinimumOfSearch(t *testing.T) {
	for _, tc := range []struct {
		endpoint string
		limit    int
		want     string
		kept     int
	}{
		{"search", 1, "8", 1}, {"search", 7, "8", 7}, {"search", 8, "8", 8}, {"search", 9, "9", 9}, {"search", 50, "50", 12},
		{"trending", 1, "1", 1}, {"trending", 3, "3", 3},
	} {
		t.Run(fmt.Sprintf("%s limit %d", tc.endpoint, tc.limit), func(t *testing.T) {
			e := gifSetup(t, nil)
			e.SetPage(giftest.Page{Items: giftest.Items(gifTestCDN, 12), HasNext: true})
			q := gif.Query{Text: "x", Limit: tc.limit, Page: 2}
			var res gif.Results
			var err error
			if tc.endpoint == "search" {
				res, err = e.c.Search(context.Background(), q)
			} else {
				res, err = e.c.Trending(context.Background(), q)
			}
			if err != nil {
				t.Fatal(err)
			}
			if got := e.Requests()[0].Query.Get("per_page"); got != tc.want {
				t.Errorf("per_page = %q, want %q", got, tc.want)
			}
			if len(res.Items) != tc.kept {
				t.Errorf("%d results, want %d (the response is cut to the limit)", len(res.Items), tc.kept)
			}
			if got := e.Requests()[0].Query.Get("page"); got != "2" {
				t.Errorf("page = %q: the page is KLIPY's page", got)
			}
			if res.NextPage == nil || *res.NextPage != 3 {
				t.Errorf("next page %v, want 3 (KLIPY's has_next)", res.NextPage)
			}
		})
	}
}

// KLIPY's locale is an ISO 3166 alpha-2 country code in lower case: it comes from the region of the
// BCP 47 hint; a hint without a region names no country and the parameter is left out.
func TestGifLocaleIsTheCountryCode(t *testing.T) {
	for _, tc := range []struct{ locale, want string }{
		{"pt-BR", "br"}, {"en-US", "us"}, {"it-IT", "it"}, {"de-CH", "ch"}, {"it", ""}, {"", ""},
	} {
		t.Run(tc.locale, func(t *testing.T) {
			e := gifSetup(t, nil)
			for _, search := range []bool{true, false} {
				q := gif.Query{Text: "x", Locale: tc.locale, Limit: 10, Page: 1}
				var err error
				if search {
					_, err = e.c.Search(context.Background(), q)
				} else {
					_, err = e.c.Trending(context.Background(), q)
				}
				if err != nil {
					t.Fatal(err)
				}
			}
			for _, r := range e.Requests() {
				got, has := r.Query.Get("locale"), r.Query.Has("locale")
				if got != tc.want || has != (tc.want != "") {
					t.Errorf("locale = %q (present %v), want %q", got, has, tc.want)
				}
			}
		})
	}
}

// content_filter is KLIPY's vocabulary; anything else is refused at start-up, never forwarded.
func TestGifContentFilterVocabulary(t *testing.T) {
	for _, v := range []string{"off", "low", "medium", "high", "HIGH", " Medium "} {
		e := gifSetup(t, func(o *gif.Options) { o.ContentFilter = v })
		if _, err := e.c.Search(context.Background(), gifQuery("x")); err != nil {
			t.Fatal(err)
		}
		if _, err := e.c.Trending(context.Background(), gif.Query{Limit: 5, Page: 1}); err != nil {
			t.Fatal(err)
		}
		want := strings.ToLower(strings.TrimSpace(v))
		for _, r := range e.Requests() {
			if got := r.Query.Get("content_filter"); got != want {
				t.Errorf("content_filter %q sent as %q, want %q", v, got, want)
			}
		}
	}
	for _, v := range []string{"strict", "none", "0", "high,off", "high&x=1"} {
		if _, err := gif.New(gif.Options{Key: "k", ContentFilter: v, MediaAllowed: gifTestAllowed}); err == nil {
			t.Errorf("content filter %q is accepted", v)
		}
	}
}

// An advertisement (type "ad", content is HTML) never reaches the browser, wherever it sits in the page.
func TestGifAdvertisementsAreDropped(t *testing.T) {
	items := giftest.Items(gifTestCDN, 3)
	page := []giftest.Item{{ID: "ad-0", Ad: true}, items[0], {ID: 99, Ad: true}, items[1], items[2], {ID: "ad-9", Ad: true}}
	e := gifSetup(t, nil)
	e.SetPage(giftest.Page{Items: page})
	for _, search := range []bool{true, false} {
		var res gif.Results
		var err error
		if search {
			res, err = e.c.Search(context.Background(), gifQuery("x"))
		} else {
			res, err = e.c.Trending(context.Background(), gif.Query{Limit: 24, Page: 1})
		}
		if err != nil {
			t.Fatal(err)
		}
		var ids []string
		for _, it := range res.Items {
			ids = append(ids, it.ID)
		}
		if strings.Join(ids, ",") != "1,2,3" {
			t.Fatalf("kept %v, want the three gifs", ids)
		}
		b, _ := json.Marshal(res)
		if strings.Contains(string(b), "script") || strings.Contains(string(b), "onclick") || strings.Contains(string(b), "ad-") {
			t.Fatalf("an advertisement leaked: %s", b)
		}
	}
	// A page of advertisements only: an empty page and a warning that names the reason.
	e = gifSetup(t, nil)
	e.SetPage(giftest.Page{Items: []giftest.Item{{ID: 1, Ad: true}, {ID: 2, Ad: true}}})
	res, err := e.c.Search(context.Background(), gifQuery("x"))
	if err != nil || len(res.Items) != 0 {
		t.Fatalf("%v %v", res, err)
	}
	if l := e.logs.String(); !strings.Contains(l, `"level":"WARN"`) || !strings.Contains(l, `"ads":2`) || !strings.Contains(l, `"off_allow_list":0`) {
		t.Fatalf("the warning must say that two advertisements were dropped: %s", l)
	}
}

// A key that needs escaping stays inside its path segment.
func TestGifKeyIsEscapedInThePath(t *testing.T) {
	e := gifSetup(t, func(o *gif.Options) { o.Key = "a/b?c#d e" })
	if _, err := e.c.Search(context.Background(), gifQuery("x")); err != nil {
		t.Fatal(err)
	}
	r := e.Requests()[0]
	if want := "/api/v1/a%2Fb%3Fc%23d%20e/gifs/search"; r.Path != want {
		t.Fatalf("path %q, want %q", r.Path, want)
	}
}

func TestGifQueryBounds(t *testing.T) {
	long := strings.Repeat("é", 101)
	for _, tc := range []struct {
		name  string
		q     gif.Query
		field string // "" = accepted
	}{
		{"ok", gif.Query{Text: "cat", Limit: 24, Page: 1}, ""},
		{"q is 100 characters", gif.Query{Text: strings.Repeat("é", 100), Limit: 1, Page: 1}, ""},
		{"empty q", gif.Query{Text: "", Limit: 24, Page: 1}, "q"},
		{"blank q", gif.Query{Text: " \t\n ", Limit: 24, Page: 1}, "q"},
		{"q of 101 characters", gif.Query{Text: long, Limit: 24, Page: 1}, "q"},
		{"control in q", gif.Query{Text: "a\x00b", Limit: 24, Page: 1}, "q"},
		{"invalid UTF-8 in q", gif.Query{Text: "a\xffb", Limit: 24, Page: 1}, "q"},
		{"locale ll", gif.Query{Text: "x", Locale: "it", Limit: 24, Page: 1}, ""},
		{"locale ll-CC", gif.Query{Text: "x", Locale: "pt-BR", Limit: 24, Page: 1}, ""},
		{"locale upper", gif.Query{Text: "x", Locale: "IT", Limit: 24, Page: 1}, "locale"},
		{"locale lower region", gif.Query{Text: "x", Locale: "it-it", Limit: 24, Page: 1}, "locale"},
		{"locale underscore", gif.Query{Text: "x", Locale: "it_IT", Limit: 24, Page: 1}, "locale"},
		{"locale long", gif.Query{Text: "x", Locale: "ita", Limit: 24, Page: 1}, "locale"},
		{"limit 0", gif.Query{Text: "x", Limit: 0, Page: 1}, "limit"},
		{"limit 50", gif.Query{Text: "x", Limit: 50, Page: 1}, ""},
		{"limit 51", gif.Query{Text: "x", Limit: 51, Page: 1}, "limit"},
		{"page 0", gif.Query{Text: "x", Limit: 24, Page: 0}, "page"},
		{"page 50", gif.Query{Text: "x", Limit: 24, Page: 50}, ""},
		{"page 51", gif.Query{Text: "x", Limit: 24, Page: 51}, "page"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := gifSetup(t, nil)
			_, err := e.c.Search(context.Background(), tc.q)
			if tc.field == "" {
				if err != nil {
					t.Fatalf("refused: %v", err)
				}
				return
			}
			var qe *gif.QueryError
			if !errors.As(err, &qe) || qe.Field != tc.field || !errors.Is(err, gif.ErrInvalidQuery) {
				t.Fatalf("err = %v, want a QueryError on %q", err, tc.field)
			}
			if e.Count() != 0 {
				t.Fatalf("an invalid query reached the upstream (%d requests)", e.Count())
			}
		})
	}
	// Trending has no text: an empty one is fine, the other bounds hold.
	e := gifSetup(t, nil)
	if _, err := e.c.Trending(context.Background(), gif.Query{Limit: 24, Page: 1}); err != nil {
		t.Fatalf("trending without text: %v", err)
	}
	if _, err := e.c.Trending(context.Background(), gif.Query{Limit: 51, Page: 1}); !errors.Is(err, gif.ErrInvalidQuery) {
		t.Fatalf("trending limit 51: %v", err)
	}
}

func TestGifResultsAreTrimmedToTheAllowList(t *testing.T) {
	good := giftest.Items(gifTestCDN, 1)[0]
	mk := func(mod func(*giftest.Item)) giftest.Item {
		it := giftest.Items(gifTestCDN, 1)[0]
		mod(&it)
		return it
	}
	items := []giftest.Item{
		good,
		mk(func(i *giftest.Item) { i.ID = 2; i.GIF = "https://evil.test/ii/2/g.gif" }),
		mk(func(i *giftest.Item) { i.ID = 3; i.Preview = "https://evil.test/ii/3/s.gif" }),
		mk(func(i *giftest.Item) { i.ID = 4; i.GIF = "http://" + gifTestCDN + "/ii/4/g.gif" }),
		mk(func(i *giftest.Item) { i.ID = 5; i.GIF = "https://" + gifTestCDN + ".evil.test/ii/5/g.gif" }),
		mk(func(i *giftest.Item) { i.ID = 6; i.MP4 = "https://evil.test/ii/6/g.mp4" }), // kept, without the MP4
		mk(func(i *giftest.Item) { i.ID = 7; i.GIF = "javascript:alert(1)" }),
		mk(func(i *giftest.Item) { i.ID = 8; i.GIF = ""; i.Preview = "" }),
		mk(func(i *giftest.Item) { i.ID = "bad id/../" }),
		mk(func(i *giftest.Item) { i.ID = "ok-9_A" }), // a string id
	}
	e := gifSetup(t, nil)
	e.SetPage(giftest.Page{Items: items})
	res, err := e.c.Search(context.Background(), gifQuery("x"))
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, it := range res.Items {
		ids = append(ids, it.ID)
		for _, u := range []string{it.URL, it.PreviewURL, it.MP4URL} {
			if u != "" && !gifTestAllowed(u) {
				t.Errorf("item %s: URL %q is not on the allow-list", it.ID, u)
			}
		}
	}
	if want := "1,6,ok-9_A"; strings.Join(ids, ",") != want {
		t.Fatalf("kept ids %v, want %s", ids, want)
	}
	if res.Items[1].MP4URL != "" {
		t.Errorf("an MP4 off the allow-list was kept: %q", res.Items[1].MP4URL)
	}
	if res.Items[0].MP4URL == "" || res.Items[0].Width != 480 || res.Items[0].Height != 270 || res.Items[0].Title != "GIF 1" {
		t.Errorf("the good item lost fields: %+v", res.Items[0])
	}
	if res.Items[0].URL != good.GIF || res.Items[0].PreviewURL != good.Preview {
		t.Errorf("URLs were rewritten: %+v", res.Items[0])
	}
}

func TestGifAllDroppedIsAnEmptyListAndAWarning(t *testing.T) {
	t.Run("off the allow-list", func(t *testing.T) {
		e := gifSetup(t, nil)
		e.SetPage(giftest.Page{Items: giftest.Items("other.example", 3)})
		res, err := e.c.Search(context.Background(), gifQuery("x"))
		if err != nil {
			t.Fatal(err)
		}
		if res.Items == nil || len(res.Items) != 0 {
			t.Fatalf("items = %#v, want an empty non-nil slice", res.Items)
		}
		l := e.logs.String()
		if !strings.Contains(l, `"level":"WARN"`) || !strings.Contains(l, `"off_allow_list":3`) || !strings.Contains(l, `"bad_shape":0`) ||
			!strings.Contains(l, `"first_off_allow_list_host":"other.example"`) || strings.Contains(l, "/ii/") {
			t.Fatalf("expected a warning with the count and the host and no URL path: %s", l)
		}
	})
	t.Run("items of another shape", func(t *testing.T) {
		e := gifSetup(t, nil)
		e.SetHandler(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"result":true,"data":{"data":[{"id":1,"files":{}},{"id":"a/b","file":{}},{"id":3,"file":{"md":{"webp":{"url":"https://cdn.test/a.webp"}}}}]}}`))
		})
		res, err := e.c.Search(context.Background(), gifQuery("x"))
		if err != nil || len(res.Items) != 0 {
			t.Fatalf("%v %v", res, err)
		}
		l := e.logs.String()
		if !strings.Contains(l, `"level":"WARN"`) || !strings.Contains(l, `"bad_shape":3`) || !strings.Contains(l, `"off_allow_list":0`) {
			t.Fatalf("the warning must blame the shape, not the allow-list: %s", l)
		}
	})
}

func TestGifLimitPagingAndFields(t *testing.T) {
	e := gifSetup(t, nil)
	e.SetPage(giftest.Page{Items: giftest.Items(gifTestCDN, 10), HasNext: true})
	res, err := e.c.Search(context.Background(), gif.Query{Text: "x", Limit: 4, Page: 7})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Items) != 4 {
		t.Fatalf("%d items, want the limit (4)", len(res.Items))
	}
	if res.NextPage == nil || *res.NextPage != 8 {
		t.Fatalf("next page %v, want 8", res.NextPage)
	}
	// Last allowed page: no next page even if upstream has more.
	res, err = e.c.Search(context.Background(), gif.Query{Text: "x", Limit: 4, Page: gif.PageMax})
	if err != nil {
		t.Fatal(err)
	}
	if res.NextPage != nil {
		t.Fatalf("next page %d beyond the maximum", *res.NextPage)
	}
	e.SetPage(giftest.Page{Items: giftest.Items(gifTestCDN, 2)})
	if res, err = e.c.Search(context.Background(), gif.Query{Text: "y", Limit: 4, Page: 1}); err != nil || res.NextPage != nil {
		t.Fatalf("no has_next must give no next page: %v %v", res.NextPage, err)
	}
}

func TestGifTitleAndDimensionsAreCleaned(t *testing.T) {
	it := giftest.Items(gifTestCDN, 1)[0]
	it.Title = "  hi\x00 \u202eevil\u200b" + strings.Repeat("x", 300)
	it.Width, it.Height = -5, 1<<20
	e := gifSetup(t, nil)
	e.SetPage(giftest.Page{Items: []giftest.Item{it}})
	res, err := e.c.Search(context.Background(), gifQuery("x"))
	if err != nil || len(res.Items) != 1 {
		t.Fatalf("%v %v", res, err)
	}
	got := res.Items[0]
	if strings.ContainsAny(got.Title, "\x00\u202e\u200b") || !strings.HasPrefix(got.Title, "hi evil") || len([]rune(got.Title)) > 200 {
		t.Errorf("title not cleaned: %q", got.Title)
	}
	if got.Width != 0 || got.Height != 0 {
		t.Errorf("absurd dimensions kept: %dx%d", got.Width, got.Height)
	}
}

func TestGifCache(t *testing.T) {
	t.Run("hit within the TTL, miss after", func(t *testing.T) {
		e := gifSetup(t, nil)
		e.SetPage(giftest.Page{Items: giftest.Items(gifTestCDN, 2)})
		q := gifQuery("cats")
		r1, _ := e.c.Search(context.Background(), q)
		r2, _ := e.c.Search(context.Background(), q)
		if e.Count() != 1 || len(r1.Items) != 2 || len(r2.Items) != 2 {
			t.Fatalf("a repeated query must be served from the cache: %d upstream requests", e.Count())
		}
		*e.now = e.now.Add(59 * time.Second)
		if _, err := e.c.Search(context.Background(), q); err != nil || e.Count() != 1 {
			t.Fatalf("at 59 s the entry must still be valid (%d requests, %v)", e.Count(), err)
		}
		*e.now = e.now.Add(2 * time.Second)
		if _, err := e.c.Search(context.Background(), q); err != nil || e.Count() != 2 {
			t.Fatalf("after 60 s the entry must be refetched (%d requests, %v)", e.Count(), err)
		}
	})
	t.Run("the key is endpoint, query, country, limit and page", func(t *testing.T) {
		e := gifSetup(t, nil)
		base := gif.Query{Text: "cats", Locale: "pt-BR", Limit: 10, Page: 1}
		variants := []func(*gif.Query){
			func(q *gif.Query) {}, // the base itself
			func(q *gif.Query) { q.Text = "dogs" },
			func(q *gif.Query) { q.Locale = "it-IT" },
			func(q *gif.Query) { q.Limit = 11 },
			func(q *gif.Query) { q.Page = 2 },
		}
		for _, v := range variants {
			q := base
			v(&q)
			if _, err := e.c.Search(context.Background(), q); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := e.c.Trending(context.Background(), gif.Query{Limit: 10, Page: 1, Locale: "pt-BR"}); err != nil {
			t.Fatal(err)
		}
		if e.Count() != len(variants)+1 {
			t.Fatalf("%d upstream requests, want one per distinct key (%d)", e.Count(), len(variants)+1)
		}
		// Whitespace is normalised before the key is made.
		before := e.Count()
		if _, err := e.c.Search(context.Background(), gif.Query{Text: "  cats ", Locale: "pt-BR", Limit: 10, Page: 1}); err != nil || e.Count() != before {
			t.Fatalf("a query that differs by white space must share the entry (%d, %v)", e.Count()-before, err)
		}
		// Two hints that send the same upstream request (no country) share the entry.
		if _, err := e.c.Search(context.Background(), gif.Query{Text: "cats", Locale: "en", Limit: 10, Page: 1}); err != nil {
			t.Fatal(err)
		}
		before = e.Count()
		if _, err := e.c.Search(context.Background(), gif.Query{Text: "cats", Locale: "it", Limit: 10, Page: 1}); err != nil || e.Count() != before {
			t.Fatalf("locales without a country must share the entry (%d, %v)", e.Count()-before, err)
		}
	})
	t.Run("errors are not cached", func(t *testing.T) {
		e := gifSetup(t, nil)
		e.SetHandler(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusInternalServerError) })
		if _, err := e.c.Search(context.Background(), gifQuery("x")); err == nil {
			t.Fatal("expected an error")
		}
		e.SetPage(giftest.Page{Items: giftest.Items(gifTestCDN, 1)})
		if res, err := e.c.Search(context.Background(), gifQuery("x")); err != nil || len(res.Items) != 1 {
			t.Fatalf("after the failure the next call must go upstream again: %v %v", res, err)
		}
		if e.Count() != 2 {
			t.Fatalf("%d upstream requests, want 2", e.Count())
		}
	})
	t.Run("the cache is bounded", func(t *testing.T) {
		e := gifSetup(t, func(o *gif.Options) { o.CacheEntries = 2 })
		for _, q := range []string{"a", "b", "c"} {
			if _, err := e.c.Search(context.Background(), gifQuery(q)); err != nil {
				t.Fatal(err)
			}
		}
		if e.Count() != 3 {
			t.Fatalf("setup: %d", e.Count())
		}
		// "c" and "b" are in, "a" was evicted (least recently used).
		for _, q := range []string{"c", "b"} {
			if _, err := e.c.Search(context.Background(), gifQuery(q)); err != nil {
				t.Fatal(err)
			}
		}
		if e.Count() != 3 {
			t.Fatalf("the two newest entries must be cached (%d requests)", e.Count())
		}
		if _, err := e.c.Search(context.Background(), gifQuery("a")); err != nil || e.Count() != 4 {
			t.Fatalf("the oldest entry must have been evicted (%d requests, %v)", e.Count(), err)
		}
	})
	t.Run("a custom TTL", func(t *testing.T) {
		e := gifSetup(t, func(o *gif.Options) { o.CacheTTL = 5 * time.Second })
		_, _ = e.c.Search(context.Background(), gifQuery("x"))
		*e.now = e.now.Add(6 * time.Second)
		_, _ = e.c.Search(context.Background(), gifQuery("x"))
		if e.Count() != 2 {
			t.Fatalf("%d requests, want 2", e.Count())
		}
	})
}

func gifBody(s string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(s)) }
}

// An explicit empty list is a legitimate empty page, without a warning.
func TestGifEmptyListIsAnEmptyPage(t *testing.T) {
	for _, body := range []string{`{"result":true,"data":{"data":[],"has_next":false}}`, `{"data":{"data":[]}}`} {
		e := gifSetup(t, nil)
		e.SetHandler(gifBody(body))
		res, err := e.c.Search(context.Background(), gifQuery("x"))
		if err != nil || res.Items == nil || len(res.Items) != 0 || res.NextPage != nil {
			t.Fatalf("%s: %#v %v", body, res, err)
		}
		if strings.Contains(e.logs.String(), `"level":"WARN"`) {
			t.Fatalf("%s: a legitimate empty page logged a warning: %s", body, e.logs.String())
		}
	}
}

func TestGifUpstreamFailures(t *testing.T) {
	big := bytes.Repeat([]byte("x"), 1<<20+10)
	for _, tc := range []struct {
		name       string
		handler    http.HandlerFunc
		reason     string
		wantStatus int
	}{
		{"500", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) }, gif.ReasonStatus, 500},
		{"404", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(404) }, gif.ReasonStatus, 404},
		{"401 key refused", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(401) }, gif.ReasonAuth, 401},
		{"403 key refused", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(403) }, gif.ReasonAuth, 403},
		{"429", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(429) }, gif.ReasonRateLimited, 429},
		{"redirect to another host", func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "https://evil.test/steal?k="+r.URL.Path, http.StatusFound)
		}, gif.ReasonRedirect, 302},
		{"not JSON", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("<html>")) }, gif.ReasonMalformed, 0},
		{"result false", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"result":false,"data":{}}`)) }, gif.ReasonMalformed, 0},
		{"wrong shape", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"data":{"data":"nope"}}`)) }, gif.ReasonMalformed, 0},
		// An answer that is not KLIPY's envelope is a failure, never an empty page: the list is
		// required, only an explicit [] is an empty page.
		{"envelope: other key", gifBody(`{"result":true,"data":{"gifs":[{"id":1}]}}`), gif.ReasonMalformed, 0},
		{"envelope: results", gifBody(`{"results":[{"id":1}]}`), gif.ReasonMalformed, 0},
		{"envelope: empty object", gifBody(`{}`), gif.ReasonMalformed, 0},
		{"envelope: data null", gifBody(`{"result":true,"data":null}`), gif.ReasonMalformed, 0},
		{"envelope: list null", gifBody(`{"result":true,"data":{"data":null}}`), gif.ReasonMalformed, 0},
		{"envelope: items key", gifBody(`{"data":{"items":[]}}`), gif.ReasonMalformed, 0},
		{"envelope: array", gifBody(`[]`), gif.ReasonMalformed, 0},
		{"body over the limit", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(big) }, gif.ReasonTooLarge, 0},
		{"error body echoing the key", func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(500)
			_, _ = w.Write([]byte("failed for " + r.URL.Path))
		}, gif.ReasonStatus, 500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := gifSetup(t, nil)
			e.SetHandler(tc.handler)
			_, err := e.c.Search(context.Background(), gifQuery("x"))
			var ue *gif.UpstreamError
			if !errors.As(err, &ue) {
				t.Fatalf("err = %v, want *UpstreamError", err)
			}
			if ue.Reason != tc.reason || ue.Status != tc.wantStatus {
				t.Fatalf("reason %q status %d, want %q %d", ue.Reason, ue.Status, tc.reason, tc.wantStatus)
			}
			if e.Count() != 1 {
				t.Fatalf("%d upstream requests: a redirect must not be followed and nothing is retried", e.Count())
			}
			gifAssertNoCanary(t, err.Error(), e.logs.String())
			if l := e.logs.String(); !strings.Contains(l, `"level":"WARN"`) || !strings.Contains(l, `"reason":"`+tc.reason+`"`) {
				t.Fatalf("the failure must be logged as a warning with its class %q: %s", tc.reason, l)
			}
		})
	}
}

// timeoutErr is a net.Error that says it timed out.
type timeoutErr struct{}

func (timeoutErr) Error() string   { return "i/o timeout" }
func (timeoutErr) Timeout() bool   { return true }
func (timeoutErr) Temporary() bool { return true }

var _ net.Error = timeoutErr{}

// failingTransport fails every request the way net/http does: with a *url.Error that quotes the
// full URL, which carries the key in its path.
type failingTransport struct{ inner error }

func (f failingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	return nil, f.inner
}

func TestGifTransportErrorsAreReducedToAClass(t *testing.T) {
	leak := func(err error) error {
		return &url.Error{Op: "Get", URL: "https://api.klipy.com/api/v1/" + gifTestKey + "/gifs/search?q=x", Err: err}
	}
	for _, tc := range []struct {
		name   string
		err    error
		reason string
	}{
		{"timeout", leak(timeoutErr{}), gif.ReasonTimeout},
		{"deadline", leak(context.DeadlineExceeded), gif.ReasonTimeout},
		{"refused", leak(errors.New("dial tcp 10.0.0.1:443: connect: connection refused")), gif.ReasonNetwork},
		{"tls", leak(fmt.Errorf("tls: failed to verify certificate for %s", gifTestKey)), gif.ReasonNetwork},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := gifSetup(t, func(o *gif.Options) { o.Transport = failingTransport{tc.err} })
			_, err := e.c.Search(context.Background(), gifQuery("x"))
			var ue *gif.UpstreamError
			if !errors.As(err, &ue) || ue.Reason != tc.reason {
				t.Fatalf("err = %v, want reason %q", err, tc.reason)
			}
			var uerr *url.Error
			if errors.As(err, &uerr) {
				t.Fatal("the *url.Error (it quotes the URL, key included) leaked through the error chain")
			}
			gifAssertNoCanary(t, err.Error(), e.logs.String())
		})
	}
}

func TestGifCanceledRequestIsNotAnOperatorWarning(t *testing.T) {
	e := gifSetup(t, nil)
	e.SetHandler(func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() })
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := e.c.Search(ctx, gifQuery("x"))
	var ue *gif.UpstreamError
	if !errors.As(err, &ue) || ue.Reason != gif.ReasonCanceled {
		t.Fatalf("err = %v, want a canceled UpstreamError", err)
	}
	if strings.Contains(e.logs.String(), `"level":"WARN"`) {
		t.Fatalf("a request cancelled by its caller logged a warning: %s", e.logs.String())
	}
	gifAssertNoCanary(t, err.Error(), e.logs.String())
}

// The key is in the request path and nowhere else: not in what the client returns, not in an
// error, not in a log line at debug level, whatever the upstream does.
func TestGifKeyNeverLeaves(t *testing.T) {
	e := gifSetup(t, nil)
	good := giftest.Page{Items: giftest.Items(gifTestCDN, 3), HasNext: true}
	var results []string
	for i, h := range []http.HandlerFunc{
		func(w http.ResponseWriter, _ *http.Request) { giftest.Respond(w, good) },
		func(w http.ResponseWriter, r *http.Request) {
			// An upstream that reflects the request in its answer (the path carries the key).
			w.Header().Set("X-Debug", r.URL.Path)
			w.WriteHeader(500)
			_, _ = w.Write([]byte(r.URL.String()))
		},
		func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"result":true,"error":"` + r.URL.Path + `"`))
		},
	} {
		e.SetHandler(h)
		res, err := e.c.Search(context.Background(), gifQuery(fmt.Sprint("q", i)))
		b, _ := json.Marshal(res)
		results = append(results, string(b))
		if err != nil {
			results = append(results, err.Error())
		}
		resT, errT := e.c.Trending(context.Background(), gif.Query{Limit: 3, Page: i + 1})
		b, _ = json.Marshal(resT)
		results = append(results, string(b))
		if errT != nil {
			results = append(results, errT.Error())
		}
	}
	gifAssertNoCanary(t, append(results, e.logs.String())...)
	if strings.Contains(fmt.Sprintf("%v %+v %#v %s", e.c, e.c, e.c, e.c.String()), gifTestKey) {
		t.Fatal("the key shows in the formatted client")
	}
	if !strings.Contains(e.logs.String(), `"host":"api.klipy.com"`) {
		t.Fatalf("the failure log must carry the fixed host: %s", e.logs.String())
	}
}

func gifAssertNoCanary(t *testing.T, texts ...string) {
	t.Helper()
	for _, s := range texts {
		if strings.Contains(s, gifTestKey) || strings.Contains(s, url.PathEscape(gifTestKey)) {
			t.Fatalf("the key leaked: %.300s", s)
		}
	}
}

// Concurrent identical queries are safe (run with -race) and share the cache.
func TestGifConcurrentUse(t *testing.T) {
	e := gifSetup(t, nil)
	e.SetPage(giftest.Page{Items: giftest.Items(gifTestCDN, 5)})
	var wg sync.WaitGroup
	for i := range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := e.c.Search(context.Background(), gifQuery(fmt.Sprint("q", i%4))); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if n := e.Count(); n < 4 || n > 16 {
		t.Fatalf("%d upstream requests", n)
	}
}

// The advertisement marker is compared without regard to case or surrounding white space.
func TestGifAdvertisementTypeIsMatchedLeniently(t *testing.T) {
	for _, typ := range []string{"ad", "AD", "Ad", " ad ", "\tAD\n"} {
		e := gifSetup(t, nil)
		e.SetHandler(gifBody(`{"result":true,"data":{"data":[` +
			`{"id":1,"type":` + strconv.Quote(typ) + `,"content":"<script>x</script>","file":{"md":{"gif":{"url":"https://cdn.test/a.gif"}},"sm":{"gif":{"url":"https://cdn.test/s.gif"}}}},` +
			`{"id":2,"type":"gif","file":{"md":{"gif":{"url":"https://cdn.test/b.gif"}},"sm":{"gif":{"url":"https://cdn.test/t.gif"}}}}]}}`))
		res, err := e.c.Search(context.Background(), gifQuery("x"))
		if err != nil || len(res.Items) != 1 || res.Items[0].ID != "2" {
			t.Fatalf("type %q: %+v %v", typ, res, err)
		}
		if !strings.Contains(e.logs.String(), `"ads":1`) {
			t.Errorf("type %q: the drop must be counted as an advertisement: %s", typ, e.logs.String())
		}
	}
}

// KLIPY's documentation does not fix where has_next sits: inside data, at the top level, or nowhere.
func TestGifHasNextPosition(t *testing.T) {
	item := `{"id":1,"file":{"md":{"gif":{"url":"https://cdn.test/a.gif"}},"sm":{"gif":{"url":"https://cdn.test/s.gif"}}}}`
	for _, tc := range []struct {
		name string
		body string
		want int // 0: no next page
	}{
		{"inside data", `{"data":{"data":[` + item + `],"has_next":true}}`, 4},
		{"top level", `{"has_next":true,"data":{"data":[` + item + `]}}`, 4},
		{"absent", `{"data":{"data":[` + item + `]}}`, 0},
		{"inside data false", `{"data":{"data":[` + item + `],"has_next":false}}`, 0},
		{"top level false", `{"has_next":false,"data":{"data":[` + item + `]}}`, 0},
		{"data wins over the top level (true inside)", `{"has_next":false,"data":{"data":[` + item + `],"has_next":true}}`, 4},
		{"data wins over the top level (false inside)", `{"has_next":true,"data":{"data":[` + item + `],"has_next":false}}`, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := gifSetup(t, nil)
			e.SetHandler(gifBody(tc.body))
			res, err := e.c.Search(context.Background(), gif.Query{Text: "x", Limit: 10, Page: 3})
			if err != nil || len(res.Items) != 1 {
				t.Fatalf("%+v %v", res, err)
			}
			switch {
			case tc.want == 0 && res.NextPage != nil:
				t.Fatalf("next page %d, want none", *res.NextPage)
			case tc.want != 0 && (res.NextPage == nil || *res.NextPage != tc.want):
				t.Fatalf("next page %v, want %d", res.NextPage, tc.want)
			}
		})
	}
}
