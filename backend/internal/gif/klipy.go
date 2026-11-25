// Package gif is the server side of the chat GIF search ([01] section 2.2, Fix 9): a proxy to the
// KLIPY GIF API that keeps the provider key on the server, trims every answer to media on the
// GIF CDN allow-list, and caches answers for a short while.
//
// What the package guarantees:
//
//   - The key is a config.Secret until the request is built (Secret.Reveal is called in one
//     place, Client.buildURL) and never appears in an answer, a header the browser sees, a log
//     line or an error. KLIPY takes the key in the URL path (hypothesis, see below), so every
//     error that could carry the URL (*url.Error) is reduced to a class (UpstreamError.Reason)
//     before it leaves the client, and logs carry the fixed host, never the URL.
//   - The host is fixed in the code (Host): no configuration and no client input chooses where
//     a request goes. Redirects are never followed. The request has a timeout, the response a
//     size limit.
//   - A result reaches the caller only when the media URLs it would show are accepted by
//     Options.MediaAllowed (the GIF CDN allow-list of protocol.IsGIFMediaURL: this package may
//     not import protocol, so the caller injects it). The others are dropped, never rewritten.
//   - Answers are cached for Options.CacheTTL (60 s by default; [04]) per (endpoint, query,
//     country, limit, page), in a bounded LRU. Errors are never cached.
//
// The wire format of KLIPY is not in the specification of this project. The client implements
// KLIPY's public documentation (docs.klipy.com: endpoints, parameters, answer, media hosts), and
// the whole dependency on it is in klipyRequest (what is asked) and decodeKlipy (what is read).
// What the documentation does not state, and a real key must confirm, is marked UNVERIFIED in
// those functions.
//
// Paging. The page of the REST API is the page of KLIPY: `page` and `limit` are forwarded as
// `page` and `per_page`. KLIPY's search refuses a per_page below 8, so a search with limit < 8
// asks KLIPY for 8 results and keeps the first `limit` of them: page p then shows the first
// `limit` results of KLIPY's page p, and the other results of that page are not reachable
// (nothing is repeated). The default (gif.limit 24) and every limit from 8 up are not affected.
// Results that the proxy drops (advertisements, media off the CDN allow-list) make a page
// shorter than `limit`; `next_page` still follows KLIPY's `has_next`.
package gif

import (
	"container/list"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

// Host is the KLIPY API host. It is not configurable: a request to any other host is a bug.
const Host = "api.klipy.com"

// Bounds of a query ([04] parameters of /api/v1/gif/search).
const (
	QueryMaxRunes = 100 // q: 1..100 characters
	LimitMax      = 50  // limit: 1..50
	PageMax       = 50  // page: 1..50
)

// Defaults of the zero values of Options.
const (
	DefaultCacheTTL     = 60 * time.Second // [04]: "Results are cached 60 s"
	DefaultCacheEntries = 256
	DefaultTimeout      = 8 * time.Second
)

const (
	maxResponseBytes int64 = 1 << 20 // the biggest page (50 results) is a few hundred KiB at most
	maxTitleRunes          = 200
	maxIDLen               = 64
	maxItemsScanned        = 200 // upstream items looked at per answer (a page is at most LimitMax)
	maxDimension           = 10000
	dialTimeout            = 5 * time.Second
	tlsTimeout             = 5 * time.Second
	headerTimeout          = 5 * time.Second
	// userAgent: UNVERIFIED with a real key. KLIPY's documentation asks a browser-like User-Agent in the
	// context of advertisements, which this proxy never requests; the server's own name is kept.
	userAgent               = "Aedes-GIF-Proxy"
	customerID              = "aedes" // see klipyRequest: one fixed value, never a peer or session id
	droppedHostLogMaxRunes  = 100
	defaultMaxIdleConnsHost = 2
)

// searchMinPerPage is KLIPY's minimum per_page of a search (trending: 1).
const searchMinPerPage = 8

// Attribution is the text the UI must show next to KLIPY results ([04] GifResults.attribution).
const Attribution = "Powered by KLIPY"

// Reasons carried by UpstreamError.Reason. They are fixed words: safe in a log and in details.
const (
	ReasonTimeout     = "timeout"
	ReasonCanceled    = "canceled"
	ReasonNetwork     = "network"
	ReasonRedirect    = "redirect"
	ReasonAuth        = "auth"         // KLIPY refused the key (401/403): an operator problem
	ReasonRateLimited = "rate_limited" // KLIPY answered 429
	ReasonStatus      = "status"
	ReasonTooLarge    = "too_large"
	ReasonMalformed   = "malformed"
	ReasonRequest     = "request" // the request could not be built (never sent)
)

var (
	// ErrDisabled is returned by Disabled: the feature is off (gif.enabled: false).
	ErrDisabled = errors.New("gif: disabled")
	// ErrInvalidQuery wraps every *QueryError.
	ErrInvalidQuery = errors.New("gif: invalid query")
)

// QueryError says which parameter of a Query is out of bounds.
type QueryError struct {
	Field string // "q", "locale", "limit" or "page": the names of the REST parameters
}

func (e *QueryError) Error() string { return "gif: invalid query: " + e.Field }

// Unwrap makes errors.Is(err, ErrInvalidQuery) true.
func (e *QueryError) Unwrap() error { return ErrInvalidQuery }

// UpstreamError is a failed or unusable answer of KLIPY. Its text is fixed words: it never
// carries the URL, the key, an upstream message or a response body.
type UpstreamError struct {
	Reason string
	Status int // the HTTP status when there was one, else 0
}

func (e *UpstreamError) Error() string {
	if e.Status != 0 {
		return "gif: upstream " + e.Reason + " (http " + strconv.Itoa(e.Status) + ")"
	}
	return "gif: upstream " + e.Reason
}

// Query is one search or trending request. Text is used by Search only.
type Query struct {
	Text   string // search text, 1..QueryMaxRunes characters after trimming
	Locale string // optional BCP 47 hint: ll or ll-CC
	Limit  int    // results per page, 1..LimitMax
	Page   int    // 1-based, 1..PageMax
}

// Item is one GIF as the browser receives it ([04] schema GifItem).
type Item struct {
	ID         string `json:"id"`
	Title      string `json:"title,omitempty"`
	URL        string `json:"url"`
	PreviewURL string `json:"preview_url"`
	MP4URL     string `json:"mp4_url,omitempty"`
	Width      int    `json:"width,omitempty"`
	Height     int    `json:"height,omitempty"`
}

// Results is one page of Items. NextPage is nil on the last page. Items is never nil, and a
// Results that came out of the cache is shared: callers must not modify it.
type Results struct {
	Items    []Item
	NextPage *int
}

// Provider is what the REST layer needs from the proxy. Client implements it; Disabled is the
// stand-in when gif.enabled is false.
type Provider interface {
	// Enabled reports whether the feature is on. When false the REST layer answers gif.disabled
	// and never calls Search or Trending.
	Enabled() bool
	Search(ctx context.Context, q Query) (Results, error)
	Trending(ctx context.Context, q Query) (Results, error)
}

// Disabled is the Provider of a server with gif.enabled: false.
type Disabled struct{}

// Enabled is false.
func (Disabled) Enabled() bool { return false }

// Search returns ErrDisabled.
func (Disabled) Search(context.Context, Query) (Results, error) { return Results{}, ErrDisabled }

// Trending returns ErrDisabled.
func (Disabled) Trending(context.Context, Query) (Results, error) { return Results{}, ErrDisabled }

// Options configure New.
type Options struct {
	// Key is gif.klipy_key. Required.
	Key config.Secret
	// ContentFilter is gif.content_filter. It comes from the server configuration only: the
	// client of the REST API cannot lower it. Required.
	ContentFilter string
	// MediaAllowed decides whether a media URL may reach the browser. Required: a client without
	// the allow-list would pass whatever the upstream returns.
	MediaAllowed func(rawURL string) bool
	// Transport carries the requests. Nil is a dedicated transport (proxy from the environment,
	// timeouts, TLS verification). Tests inject giftest.Fake.Transport(): it is the only way to
	// reach a host other than Host.
	Transport http.RoundTripper
	// Logger receives the failures; nil means slog.Default.
	Logger *slog.Logger
	// Now is the clock of the cache; nil means time.Now.
	Now func() time.Time
	// CacheTTL and CacheEntries bound the cache; zero values are DefaultCacheTTL and
	// DefaultCacheEntries.
	CacheTTL     time.Duration
	CacheEntries int
	// Timeout bounds one upstream request, body included; zero is DefaultTimeout.
	Timeout time.Duration
}

// Client is the KLIPY proxy. It is safe for concurrent use.
type Client struct {
	key      config.Secret
	filter   string
	allowed  func(string) bool
	http     *http.Client
	ownTr    *http.Transport // non-nil when Close has idle connections to release
	logger   *slog.Logger
	now      func() time.Time
	cacheTTL time.Duration

	mu         sync.Mutex // guards the cache
	cache      map[string]*list.Element
	lru        *list.List // front = most recently used
	maxEntries int
}

type cacheEntry struct {
	key     string
	res     Results
	expires time.Time
}

// New builds the client. It refuses a missing key, content filter or allow-list.
func New(opts Options) (*Client, error) {
	switch {
	case !opts.Key.IsSet():
		return nil, errors.New("gif: the KLIPY key is required")
	case strings.TrimSpace(opts.ContentFilter) == "":
		return nil, errors.New("gif: the content filter is required")
	case !validContentFilter(opts.ContentFilter):
		return nil, errors.New("gif: the content filter must be one of off, low, medium, high")
	case opts.MediaAllowed == nil:
		return nil, errors.New("gif: the media allow-list is required")
	}
	c := &Client{
		key: opts.Key, filter: strings.ToLower(strings.TrimSpace(opts.ContentFilter)), allowed: opts.MediaAllowed,
		logger: opts.Logger, now: opts.Now, cacheTTL: opts.CacheTTL, maxEntries: opts.CacheEntries,
		cache: make(map[string]*list.Element), lru: list.New(),
	}
	if c.logger == nil {
		c.logger = slog.Default()
	}
	if c.now == nil {
		c.now = time.Now
	}
	if c.cacheTTL <= 0 {
		c.cacheTTL = DefaultCacheTTL
	}
	if c.maxEntries <= 0 {
		c.maxEntries = DefaultCacheEntries
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	rt := opts.Transport
	if rt == nil {
		c.ownTr = &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			DialContext:           (&net.Dialer{Timeout: dialTimeout}).DialContext,
			TLSHandshakeTimeout:   tlsTimeout,
			ResponseHeaderTimeout: headerTimeout,
			ForceAttemptHTTP2:     true,
			MaxIdleConns:          4,
			MaxIdleConnsPerHost:   defaultMaxIdleConnsHost,
			IdleConnTimeout:       time.Minute,
		}
		rt = c.ownTr
	}
	c.http = &http.Client{
		Transport: rt,
		Timeout:   timeout,
		// A redirect is never followed: the answer is the 3xx itself, which is an error.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return c, nil
}

// String, GoString and LogValue keep the fields of the client (the key is one) out of any
// formatted output: fmt reads unexported fields by reflection and would print the raw key.
func (*Client) String() string { return "gif.Client" }

// GoString implements fmt.GoStringer (%#v).
func (*Client) GoString() string { return "gif.Client" }

// LogValue implements slog.LogValuer.
func (*Client) LogValue() slog.Value { return slog.StringValue("gif.Client") }

// Enabled is true: a Client exists only for gif.enabled: true.
func (*Client) Enabled() bool { return true }

// Close releases the idle connections of the client's own transport. In-flight requests end
// with their contexts.
func (c *Client) Close() {
	if c.ownTr != nil {
		c.ownTr.CloseIdleConnections()
	}
}

// Search is GET /gifs/search of KLIPY.
func (c *Client) Search(ctx context.Context, q Query) (Results, error) {
	if err := q.Normalize(true); err != nil {
		return Results{}, err
	}
	return c.serve(ctx, "search", q)
}

// Trending is GET /gifs/trending of KLIPY. Query.Text is ignored.
func (c *Client) Trending(ctx context.Context, q Query) (Results, error) {
	q.Text = ""
	if err := q.Normalize(false); err != nil {
		return Results{}, err
	}
	return c.serve(ctx, "trending", q)
}

// Normalize checks the bounds of q and normalises Text (trimmed, inner white space collapsed).
// search says whether Text is used: Trending has no text. The REST layer calls it to answer 400
// before anything else happens; Search and Trending call it again, so a Query that did not go
// through the REST layer is held to the same bounds. The error is a *QueryError.
func (q *Query) Normalize(search bool) error {
	if search {
		q.Text = strings.Join(strings.Fields(q.Text), " ")
		n := utf8.RuneCountInString(q.Text)
		if n < 1 || n > QueryMaxRunes || !utf8.ValidString(q.Text) || strings.ContainsFunc(q.Text, unicode.IsControl) {
			return &QueryError{Field: "q"}
		}
	}
	if q.Locale != "" && !validLocale(q.Locale) {
		return &QueryError{Field: "locale"}
	}
	if q.Limit < 1 || q.Limit > LimitMax {
		return &QueryError{Field: "limit"}
	}
	if q.Page < 1 || q.Page > PageMax {
		return &QueryError{Field: "page"}
	}
	return nil
}

// validLocale is the pattern ^[a-z]{2}(-[A-Z]{2})?$ of [04] GifLocale.
func validLocale(s string) bool {
	lower := func(b byte) bool { return b >= 'a' && b <= 'z' }
	upper := func(b byte) bool { return b >= 'A' && b <= 'Z' }
	switch len(s) {
	case 2:
		return lower(s[0]) && lower(s[1])
	case 5:
		return lower(s[0]) && lower(s[1]) && s[2] == '-' && upper(s[3]) && upper(s[4])
	}
	return false
}

// validContentFilter is KLIPY's vocabulary for content_filter.
func validContentFilter(s string) bool {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "off", "low", "medium", "high":
		return true
	}
	return false
}

// countryOf is the KLIPY `locale` for a BCP 47 hint of the REST API: KLIPY wants an ISO 3166
// alpha-2 country code in lower case, so it is the region of a tag "ll-CC" ("pt-BR" -> "br").
// A bare language ("it") names no country: "" (the parameter is left out).
func countryOf(locale string) string {
	if len(locale) == 5 && validLocale(locale) {
		return strings.ToLower(locale[3:])
	}
	return ""
}

// perPage is the per_page sent to KLIPY: the limit, but never below KLIPY's minimum for search.
func perPage(endpoint string, limit int) int {
	if endpoint == "search" {
		return max(limit, searchMinPerPage)
	}
	return limit
}

func cacheKey(endpoint string, q Query) string {
	return endpoint + "\x00" + q.Text + "\x00" + countryOf(q.Locale) + "\x00" + strconv.Itoa(q.Limit) + "\x00" + strconv.Itoa(q.Page)
}

// serve answers from the cache or from KLIPY.
func (c *Client) serve(ctx context.Context, endpoint string, q Query) (Results, error) {
	key := cacheKey(endpoint, q)
	if res, ok := c.cacheGet(key); ok {
		return res, nil
	}
	res, err := c.fetch(ctx, endpoint, q)
	if err != nil {
		return Results{}, err // never cached
	}
	c.cachePut(key, res)
	return res, nil
}

func (c *Client) cacheGet(key string) (Results, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	el, ok := c.cache[key]
	if !ok {
		return Results{}, false
	}
	e := el.Value.(*cacheEntry)
	if !c.now().Before(e.expires) {
		c.lru.Remove(el)
		delete(c.cache, key)
		return Results{}, false
	}
	c.lru.MoveToFront(el)
	return e.res, true
}

func (c *Client) cachePut(key string, res Results) {
	c.mu.Lock()
	defer c.mu.Unlock()
	exp := c.now().Add(c.cacheTTL)
	if el, ok := c.cache[key]; ok {
		e := el.Value.(*cacheEntry)
		e.res, e.expires = res, exp
		c.lru.MoveToFront(el)
		return
	}
	c.cache[key] = c.lru.PushFront(&cacheEntry{key: key, res: res, expires: exp})
	for c.lru.Len() > c.maxEntries {
		oldest := c.lru.Back()
		c.lru.Remove(oldest)
		delete(c.cache, oldest.Value.(*cacheEntry).key)
	}
}

// buildURL is the only place where the key is revealed.
//
//aedes:secret-result
func (c *Client) buildURL(endpoint string, q Query) string {
	return "https://" + Host + "/api/v1/" + url.PathEscape(c.key.Reveal()) + "/gifs/" + endpoint + "?" + klipyRequest(c.filter, endpoint, q).Encode()
}

// klipyRequest is the query string of a KLIPY request (docs.klipy.com, gifs-search-api and
// gifs-trending-api):
//
//	GET https://api.klipy.com/api/v1/{app key}/gifs/search?q=&page=&per_page=&customer_id=&locale=&content_filter=
//	GET https://api.klipy.com/api/v1/{app key}/gifs/trending?page=&per_page=&customer_id=&locale=&content_filter=
//
// Documented: the key is a path segment; per_page 8..50 on search and 1..50 on trending (perPage);
// content_filter is off, low, medium or high on both endpoints, so the operator's policy applies to
// trending too; locale is an ISO 3166 alpha-2 country code in lower case (countryOf).
// The `ad-*` parameters are never sent: no advertisement is requested.
//
// customer_id is optional and means "the user in your system": one fixed value, never a peer
// id, session, IP or name (a per-user identifier handed to a third party is personal data).
// UNVERIFIED with a real key: whether KLIPY wants customer_id at all and accepts a constant, and
// whether it filters by the country of `locale` or only uses it as a hint.
func klipyRequest(filter, endpoint string, q Query) url.Values {
	v := url.Values{}
	if endpoint == "search" {
		v.Set("q", q.Text)
	}
	v.Set("content_filter", filter)
	v.Set("page", strconv.Itoa(q.Page))
	v.Set("per_page", strconv.Itoa(perPage(endpoint, q.Limit)))
	v.Set("customer_id", customerID)
	if c := countryOf(q.Locale); c != "" {
		v.Set("locale", c)
	}
	return v
}

// fetch asks KLIPY and trims the answer. Whatever goes wrong comes out as *UpstreamError, whose
// text is fixed words; the failure is logged here with the host and the class, never the URL.
func (c *Client) fetch(ctx context.Context, endpoint string, q Query) (Results, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.buildURL(endpoint, q), nil)
	if err != nil {
		// NewRequest's error quotes the URL, which carries the key: drop it.
		return Results{}, c.fail(ctx, endpoint, &UpstreamError{Reason: ReasonRequest})
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", userAgent)
	resp, err := c.http.Do(req)
	if err != nil {
		// A *url.Error quotes the URL (the key too): only its class survives.
		return Results{}, c.fail(ctx, endpoint, &UpstreamError{Reason: classify(ctx, err)})
	}
	defer func() { _ = resp.Body.Close() }()

	switch {
	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		return Results{}, c.fail(ctx, endpoint, &UpstreamError{Reason: ReasonRedirect, Status: resp.StatusCode})
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return Results{}, c.fail(ctx, endpoint, &UpstreamError{Reason: ReasonAuth, Status: resp.StatusCode})
	case resp.StatusCode == http.StatusTooManyRequests:
		return Results{}, c.fail(ctx, endpoint, &UpstreamError{Reason: ReasonRateLimited, Status: resp.StatusCode})
	case resp.StatusCode != http.StatusOK:
		return Results{}, c.fail(ctx, endpoint, &UpstreamError{Reason: ReasonStatus, Status: resp.StatusCode})
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return Results{}, c.fail(ctx, endpoint, &UpstreamError{Reason: classify(ctx, err)})
	}
	if int64(len(body)) > maxResponseBytes {
		return Results{}, c.fail(ctx, endpoint, &UpstreamError{Reason: ReasonTooLarge})
	}
	res, err := c.decodeKlipy(ctx, body, q)
	if err != nil {
		return Results{}, c.fail(ctx, endpoint, &UpstreamError{Reason: ReasonMalformed})
	}
	return res, nil
}

// fail logs the failure (class and fixed host only) and returns it.
func (c *Client) fail(ctx context.Context, endpoint string, e *UpstreamError) error {
	lvl := slog.LevelWarn
	if e.Reason == ReasonCanceled {
		lvl = slog.LevelDebug // the browser went away: not the operator's concern
	}
	attrs := []any{slog.String("host", Host), slog.String("endpoint", endpoint), slog.String("reason", e.Reason)}
	if e.Status != 0 {
		attrs = append(attrs, slog.Int("status", e.Status))
	}
	logging.FromContext(ctx, c.logger).Log(ctx, lvl, "gif: upstream request failed", attrs...)
	return e
}

// classify reduces a transport error to a reason. It reads the error, never prints it.
func classify(ctx context.Context, err error) string {
	var ne net.Error
	switch {
	case errors.Is(err, context.Canceled) || ctx.Err() != nil && !errors.Is(ctx.Err(), context.DeadlineExceeded):
		return ReasonCanceled
	case errors.Is(err, context.DeadlineExceeded) || errors.As(err, &ne) && ne.Timeout():
		return ReasonTimeout
	}
	return ReasonNetwork
}

// klipy* mirror the part of KLIPY's answer that is read (docs.klipy.com): the body is
//
//	{"result": true, "data": {"data": [ITEM...], "current_page": 1, "per_page": 24, "has_next": true}}
//	ITEM = {"id": 123, "slug": "...", "title": "...", "type": "gif", "file": {"md": {"gif": FILE, "mp4": FILE, ...}, "sm": {...}, ...}}
//	FILE = {"url": "https://static.klipy.com/...", "width": 480, "height": 270, "size": 12345}
//
// with sizes hd, md, sm and xs and formats gif, webp, jpg, mp4 and webm. An item whose `type` is
// "ad" (compared without regard to case and surrounding white space) is an advertisement (its
// content is HTML to render): it is dropped, always. UNVERIFIED with a real key: the exact position
// of has_next (read from `data` and from the top level, `data` wins; absent means no next page) and
// the `type` of an ordinary item (only "ad" is refused).
//
// The list is required: an answer without data.data is not KLIPY's answer ("malformed", so that a
// change of the envelope is a 502 and a warning, not a silent empty page), while an empty list is
// a legitimate empty page. Unknown members are ignored; ids may be numbers or strings; an item
// that does not have the shape is skipped.
type klipyAnswer struct {
	Result *bool `json:"result"`
	// HasNext: KLIPY's documentation does not fix where has_next sits, so it is read from `data` and
	// from the top level; the one inside `data` wins when both are present.
	HasNext *bool `json:"has_next"`
	Data    *struct {
		Items   *[]json.RawMessage `json:"data"` // decoded one by one: a malformed item is skipped
		HasNext *bool              `json:"has_next"`
	} `json:"data"`
}

type klipyItem struct {
	ID    flexID                     `json:"id"`
	Title string                     `json:"title"`
	File  map[string]json.RawMessage `json:"file"`
}

type klipyFile struct {
	URL    string `json:"url"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

// flexID reads an id that is a JSON number or string, as its text.
type flexID string

func (f *flexID) UnmarshalJSON(b []byte) error {
	s := strings.TrimSpace(string(b))
	if s == "null" {
		return nil
	}
	if strings.HasPrefix(s, `"`) {
		var str string
		if err := json.Unmarshal(b, &str); err != nil {
			return fmt.Errorf("gif: id: %w", err)
		}
		*f = flexID(str)
		return nil
	}
	var n json.Number
	if err := json.Unmarshal(b, &n); err != nil {
		return fmt.Errorf("gif: id: %w", err)
	}
	*f = flexID(n.String())
	return nil
}

// Preferred sizes, in order, of the GIF, its preview and the optional MP4.
var (
	gifSizes     = []string{"md", "hd", "sm", "xs"}
	previewSizes = []string{"sm", "xs", "md"}
	mp4Sizes     = []string{"md", "hd", "sm"}
)

// Reasons for which an upstream item is dropped (counted in the log, never with a URL).
const (
	dropAd      = "ad"       // type "ad": an advertisement
	dropShape   = "shape"    // not the shape of an item: id, sizes, formats
	dropOffList = "off_list" // a media URL that is not on the CDN allow-list
)

// decodeKlipy reads KLIPY's answer into the trimmed Results of q.
func (c *Client) decodeKlipy(ctx context.Context, body []byte, q Query) (Results, error) {
	var a klipyAnswer
	if err := json.Unmarshal(body, &a); err != nil {
		return Results{}, fmt.Errorf("gif: decode: %w", err)
	}
	if a.Result != nil && !*a.Result {
		return Results{}, errors.New("gif: upstream reported a failure")
	}
	if a.Data == nil || a.Data.Items == nil {
		return Results{}, errors.New("gif: the answer has no data.data list")
	}
	items := *a.Data.Items
	res := Results{Items: make([]Item, 0, min(len(items), q.Limit))}
	dropped := map[string]int{}
	firstHost := ""
	for i, raw := range items {
		if i >= maxItemsScanned || len(res.Items) >= q.Limit {
			break
		}
		var kind struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(raw, &kind) == nil && strings.EqualFold(strings.TrimSpace(kind.Type), "ad") {
			dropped[dropAd]++
			continue
		}
		var it klipyItem
		if json.Unmarshal(raw, &it) != nil {
			dropped[dropShape]++
			continue
		}
		item, reason, host := c.trimItem(it)
		if reason != "" {
			dropped[reason]++
			if reason == dropOffList && firstHost == "" {
				firstHost = host
			}
			continue
		}
		res.Items = append(res.Items, item)
	}
	if n := dropped[dropAd] + dropped[dropShape] + dropped[dropOffList]; n > 0 {
		lvl := slog.LevelDebug
		if len(res.Items) == 0 {
			lvl = slog.LevelWarn // nothing left: the operator must learn why
		}
		logging.FromContext(ctx, c.logger).Log(ctx, lvl, "gif: dropped results of the upstream answer",
			slog.Int("kept", len(res.Items)), slog.Int("ads", dropped[dropAd]), slog.Int("bad_shape", dropped[dropShape]),
			slog.Int("off_allow_list", dropped[dropOffList]), slog.String("first_off_allow_list_host", firstHost))
	}
	hasNext := a.HasNext != nil && *a.HasNext
	if a.Data.HasNext != nil {
		hasNext = *a.Data.HasNext
	}
	if hasNext && q.Page < PageMax {
		next := q.Page + 1
		res.NextPage = &next
	}
	return res, nil
}

// pick returns the first of sizes that has a usable entry of kind (gif or mp4).
func pick(file map[string]json.RawMessage, sizes []string, kind string) (klipyFile, bool) {
	for _, s := range sizes {
		raw, ok := file[s]
		if !ok {
			continue
		}
		var kinds map[string]klipyFile
		if json.Unmarshal(raw, &kinds) != nil {
			continue
		}
		if f, ok := kinds[kind]; ok && f.URL != "" {
			return f, true
		}
	}
	return klipyFile{}, false
}

// trimItem turns one upstream item into an Item, or says why it is refused (reason is one of the
// drop* constants): the id is malformed, the GIF or its preview is missing (dropShape), or one of
// their URLs is not on the allow-list (dropOffList; host is that URL's host, for the log). The
// optional MP4 is left out when it is not on the allow-list.
func (c *Client) trimItem(it klipyItem) (item Item, reason, host string) {
	id := string(it.ID)
	if !validID(id) {
		return Item{}, dropShape, ""
	}
	gifFile, ok := pick(it.File, gifSizes, "gif")
	if !ok {
		return Item{}, dropShape, ""
	}
	prev, ok := pick(it.File, previewSizes, "gif")
	if !ok {
		return Item{}, dropShape, ""
	}
	for _, u := range []string{gifFile.URL, prev.URL} {
		if !c.allowed(u) {
			return Item{}, dropOffList, hostOf(u)
		}
	}
	item = Item{
		ID: id, Title: cleanTitle(it.Title), URL: gifFile.URL, PreviewURL: prev.URL,
		Width: clampDim(gifFile.Width), Height: clampDim(gifFile.Height),
	}
	if mp4, ok := pick(it.File, mp4Sizes, "mp4"); ok && c.allowed(mp4.URL) {
		item.MP4URL = mp4.URL
	}
	return item, "", ""
}

func validID(s string) bool {
	if s == "" || len(s) > maxIDLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		b := s[i]
		isDigit, isLower, isUpper := b >= '0' && b <= '9', b >= 'a' && b <= 'z', b >= 'A' && b <= 'Z'
		if !isDigit && !isLower && !isUpper && b != '-' && b != '_' {
			return false
		}
	}
	return true
}

func clampDim(n int) int {
	if n < 0 || n > maxDimension {
		return 0
	}
	return n
}

// cleanTitle drops control and format characters (bidi overrides included) and cuts the title.
func cleanTitle(s string) string {
	if !utf8.ValidString(s) {
		return ""
	}
	var b strings.Builder
	n := 0
	for _, r := range s {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			continue
		}
		if n++; n > maxTitleRunes {
			break
		}
		b.WriteRune(r)
	}
	return strings.TrimSpace(b.String())
}

// hostOf is the host of a URL for a log line: no path, no query, bounded.
func hostOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	h := []rune(u.Hostname())
	if len(h) > droppedHostLogMaxRunes {
		h = h[:droppedHostLogMaxRunes]
	}
	return strings.Map(func(r rune) rune {
		if unicode.IsPrint(r) {
			return r
		}
		return -1
	}, string(h))
}
