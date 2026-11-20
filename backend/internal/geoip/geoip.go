// Package geoip is the optional IP-to-location lookup behind the `peer_geo` field of the
// webhook `join` event ([04] webhooks, [01] 3.x step 17).
//
// Contract:
//
//   - It never blocks a join. Peek answers from the cache only; Prefetch starts a lookup in
//     the background and returns at once; Lookup waits, but only for callers that are not on
//     a hub or a sink goroutine, and only up to the caller's context and Config.Timeout.
//   - Answers live in a bounded LRU with a TTL (Config.CacheTTL) read from an injectable
//     Clock. Failures are cached too, for a short while (negative caching), so a geo service
//     that is down is asked once per address and minute, never once per join.
//   - Concurrent lookups of the same address share one request, and at most
//     Config.MaxInflight requests run at the same time; beyond that Prefetch drops the
//     lookup (counted) instead of queueing it.
//   - Private, loopback, link-local, multicast, CGNAT, documentation and reserved addresses
//     are never looked up: they carry no location and must not leave the process.
//   - The URL comes from config.yaml (operator input, validated by config.Validate); the
//     address is the only dynamic part and is escaped for the place it lands in. Redirects
//     are never followed, the response body is capped, the request has a timeout, and the
//     dialer refuses unspecified, multicast and link-local destinations (cloud metadata).
//     A geo service on a private network is allowed: the operator chose it.
//   - The URL may carry a provider key (`?token=...`): it is never logged, and errors that
//     could contain it are reduced to a class before they reach a log line.
//
// Every goroutine belongs to the Resolver: Close cancels the in-flight requests and waits
// for them.
package geoip

import (
	"container/list"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// Defaults of the zero values of Config.
const (
	DefaultMaxEntries       = 4096
	DefaultMaxInflight      = 8
	DefaultMaxResponseBytes = 64 << 10
	// NegativeTTL caps how long a failed lookup is remembered.
	NegativeTTL = time.Minute

	maxResultKeys   = 32
	maxKeyLen       = 64
	maxValueRunes   = 256
	placeholder     = "{ip}"
	probeHostMarker = "aedes-ip-placeholder"
)

// Errors of Lookup. They never contain the URL.
var (
	// ErrSkipped: the address is not eligible (private, loopback, invalid, ...).
	ErrSkipped = errors.New("geoip: address is not eligible for a lookup")
	// ErrBusy: too many lookups are already in flight.
	ErrBusy = errors.New("geoip: too many lookups in flight")
	// ErrClosed: the resolver was closed.
	ErrClosed = errors.New("geoip: resolver closed")
	// ErrLookupFailed: the geo service did not give a usable answer (class in the message).
	ErrLookupFailed = errors.New("geoip: lookup failed")
)

// Clock is the time source of the cache.
type Clock interface{ Now() time.Time }

type realClock struct{}

func (realClock) Now() time.Time { return time.Now() }

// Config configures a Resolver. Zero values take the defaults above, except Timeout, which
// must be positive.
type Config struct {
	// URLTemplate is the lookup URL; it contains "{ip}" once or more, after the host.
	URLTemplate string
	// Timeout bounds one request (geoip.timeout).
	Timeout time.Duration
	// CacheTTL is how long an answer stays valid (geoip.cache_ttl); 0 disables the cache
	// (Peek never hits, concurrent lookups of one address are still coalesced).
	CacheTTL time.Duration

	MaxEntries       int
	MaxInflight      int
	MaxResponseBytes int64

	// Injection points (nil = production).
	Clock  Clock
	Logger *slog.Logger
	// Transport replaces the guarded transport (tests only: it bypasses the dial guard).
	Transport http.RoundTripper
}

// FromConfig maps the geoip section of config.yaml.
func FromConfig(c config.GeoIPConfig) Config {
	return Config{URLTemplate: c.URLTemplate, Timeout: c.Timeout.Std(), CacheTTL: c.CacheTTL.Std()}
}

// Stats are the counters of a Resolver (all monotonic).
type Stats struct {
	Hits      uint64 // answered from the cache (positive or negative)
	Misses    uint64 // cache lookups that found nothing usable
	Fetches   uint64 // requests sent to the geo service
	Failures  uint64 // requests that gave no usable answer
	Skipped   uint64 // addresses refused as not eligible
	Dropped   uint64 // lookups refused because MaxInflight was reached
	Evictions uint64 // entries pushed out of the LRU
}

type entry struct {
	key     netip.Addr
	geo     map[string]any // nil: negative entry
	expires time.Time
}

type call struct {
	done chan struct{}
	geo  map[string]any
	err  error
}

// Resolver looks addresses up and caches the answers. Safe for concurrent use.
type Resolver struct {
	cfg    Config
	tmpl   string
	client *http.Client
	tr     *http.Transport
	logger *slog.Logger
	clock  Clock

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup

	mu       sync.Mutex
	lru      *list.List // of *entry, front = most recent
	items    map[netip.Addr]*list.Element
	inflight map[netip.Addr]*call
	closed   bool

	hits, misses, fetches, failures, skipped, dropped, evictions atomic.Uint64
}

// New builds a Resolver; its goroutines end with ctx or Close.
func New(ctx context.Context, cfg Config) (*Resolver, error) {
	if err := checkTemplate(cfg.URLTemplate); err != nil {
		return nil, err
	}
	if cfg.Timeout <= 0 {
		return nil, errors.New("geoip: timeout must be positive")
	}
	if cfg.CacheTTL < 0 {
		return nil, errors.New("geoip: cache TTL must not be negative")
	}
	if cfg.MaxEntries <= 0 {
		cfg.MaxEntries = DefaultMaxEntries
	}
	if cfg.MaxInflight <= 0 {
		cfg.MaxInflight = DefaultMaxInflight
	}
	if cfg.MaxResponseBytes <= 0 {
		cfg.MaxResponseBytes = DefaultMaxResponseBytes
	}
	r := &Resolver{
		cfg: cfg, tmpl: cfg.URLTemplate, logger: cfg.Logger, clock: cfg.Clock,
		lru: list.New(), items: map[netip.Addr]*list.Element{}, inflight: map[netip.Addr]*call{},
	}
	if r.logger == nil {
		r.logger = slog.New(slog.DiscardHandler)
	}
	if r.clock == nil {
		r.clock = realClock{}
	}
	rt := cfg.Transport
	if rt == nil {
		d := &net.Dialer{Timeout: 5 * time.Second, ControlContext: dialControl}
		r.tr = &http.Transport{
			DialContext:           d.DialContext,
			TLSHandshakeTimeout:   5 * time.Second,
			ResponseHeaderTimeout: cfg.Timeout,
			MaxIdleConns:          2,
			IdleConnTimeout:       30 * time.Second,
			ForceAttemptHTTP2:     true,
		}
		rt = r.tr
	}
	r.client = &http.Client{
		Transport: rt,
		// A redirect is an answer from somewhere the operator did not name: never follow it.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	r.ctx, r.cancel = context.WithCancel(ctx)
	return r, nil
}

// checkTemplate: http(s), a host without the placeholder and without credentials, and at
// least one placeholder.
func checkTemplate(t string) error {
	if !strings.Contains(t, placeholder) {
		return errors.New("geoip: url template must contain {ip}")
	}
	u, err := url.Parse(strings.ReplaceAll(t, placeholder, "192.0.2.1"))
	if err != nil || !u.IsAbs() || u.Host == "" || u.Opaque != "" {
		return errors.New("geoip: url template is not an absolute URL")
	}
	if s := strings.ToLower(u.Scheme); s != "http" && s != "https" {
		return errors.New("geoip: url template scheme must be http or https")
	}
	if u.User != nil {
		return errors.New("geoip: url template must not carry credentials")
	}
	// {ip} may only be in the path, query or fragment: never in the scheme or the authority.
	probe, err := url.Parse(strings.ReplaceAll(t, placeholder, probeHostMarker))
	if err != nil || strings.Contains(probe.Host, probeHostMarker) || strings.Contains(probe.Scheme, probeHostMarker) {
		return errors.New("geoip: {ip} is only allowed in the path or the query of the url template")
	}
	return nil
}

// Close cancels the requests in flight and waits for the lookups to end. Idempotent.
func (r *Resolver) Close() {
	r.mu.Lock()
	r.closed = true
	r.mu.Unlock()
	r.cancel()
	r.wg.Wait()
	if r.tr != nil {
		r.tr.CloseIdleConnections()
	}
}

// Stats returns a snapshot of the counters.
func (r *Resolver) Stats() Stats {
	return Stats{
		Hits: r.hits.Load(), Misses: r.misses.Load(), Fetches: r.fetches.Load(), Failures: r.failures.Load(),
		Skipped: r.skipped.Load(), Dropped: r.dropped.Load(), Evictions: r.evictions.Load(),
	}
}

var ineligible = func() []netip.Prefix {
	var out []netip.Prefix
	for _, s := range []string{
		"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24",
		"203.0.113.0/24", "240.0.0.0/4", "::/128", "::1/128", "fc00::/7", "fe80::/10", "fec0::/10",
		"2001:db8::/32", "100::/64", "64:ff9b:1::/48",
	} {
		out = append(out, netip.MustParsePrefix(s))
	}
	return out
}()

// Eligible reports whether a is an address the service can say something about: a valid,
// global unicast address. The zero Addr, private, loopback, link-local, multicast, CGNAT,
// documentation and reserved ranges are not.
func Eligible(a netip.Addr) bool {
	_, ok := normalize(a)
	return ok
}

func normalize(a netip.Addr) (netip.Addr, bool) {
	if !a.IsValid() {
		return a, false
	}
	a = a.WithZone("")
	if a.Is4In6() {
		a = a.Unmap()
	}
	if a.IsUnspecified() || a.IsLoopback() || a.IsPrivate() || a.IsLinkLocalUnicast() || a.IsMulticast() ||
		a.IsLinkLocalMulticast() || a.IsInterfaceLocalMulticast() || !a.IsGlobalUnicast() {
		return a, false
	}
	for _, p := range ineligible {
		if p.Contains(a) {
			return a, false
		}
	}
	return a, true
}

// Peek returns the cached answer for ip, never doing I/O and never blocking. It returns a
// copy the caller owns. A miss, an expired entry and a remembered failure all answer false.
func (r *Resolver) Peek(ip netip.Addr) (map[string]any, bool) {
	a, ok := normalize(ip)
	if !ok {
		r.skipped.Add(1)
		return nil, false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	geo, found := r.cachedLocked(a)
	if found && geo != nil {
		r.hits.Add(1)
		return cloneResult(geo), true
	}
	if found {
		r.hits.Add(1)
	} else {
		r.misses.Add(1)
	}
	return nil, false
}

// cachedLocked returns the live entry of a (found=false when absent or expired; an expired
// entry is removed).
func (r *Resolver) cachedLocked(a netip.Addr) (map[string]any, bool) {
	el, ok := r.items[a]
	if !ok {
		return nil, false
	}
	e := el.Value.(*entry)
	if !r.clock.Now().Before(e.expires) {
		r.lru.Remove(el)
		delete(r.items, a)
		return nil, false
	}
	r.lru.MoveToFront(el)
	return e.geo, true
}

func (r *Resolver) storeLocked(a netip.Addr, geo map[string]any) {
	ttl := r.cfg.CacheTTL
	if geo == nil && ttl > NegativeTTL {
		ttl = NegativeTTL
	}
	if ttl <= 0 {
		return
	}
	e := &entry{key: a, geo: geo, expires: r.clock.Now().Add(ttl)}
	if el, ok := r.items[a]; ok {
		el.Value = e
		r.lru.MoveToFront(el)
		return
	}
	r.items[a] = r.lru.PushFront(e)
	for r.lru.Len() > r.cfg.MaxEntries {
		last := r.lru.Back()
		r.lru.Remove(last)
		delete(r.items, last.Value.(*entry).key)
		r.evictions.Add(1)
	}
}

// Prefetch starts a lookup in the background unless the answer is cached, one is already
// running, or MaxInflight is reached. It never blocks and reports nothing: use Peek later.
func (r *Resolver) Prefetch(ip netip.Addr) {
	a, ok := normalize(ip)
	if !ok {
		r.skipped.Add(1)
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	_, _ = r.beginLocked(a)
}

// Lookup returns the location of ip, from the cache or from the service. It waits for the
// answer up to ctx and Config.Timeout; a cancelled caller does not cancel the lookup, which
// finishes for the cache. The map is a copy the caller owns. Do not call it from a hub or a
// sink goroutine: use Peek and Prefetch there.
func (r *Resolver) Lookup(ctx context.Context, ip netip.Addr) (map[string]any, error) {
	a, ok := normalize(ip)
	if !ok {
		r.skipped.Add(1)
		return nil, ErrSkipped
	}
	r.mu.Lock()
	c, err := r.beginLocked(a) //nolint:contextcheck // the lookup is shared and outlives the caller: it belongs to the resolver
	r.mu.Unlock()
	if err != nil {
		return nil, err
	}
	select {
	case <-c.done:
		if c.err != nil {
			return nil, c.err
		}
		return cloneResult(c.geo), nil
	case <-ctx.Done():
		return nil, fmt.Errorf("geoip: waiting for the lookup: %w", ctx.Err())
	}
}

// beginLocked returns the call that resolves a: an already-finished one for a cache hit, the
// running one, or a new one. The caller holds r.mu.
func (r *Resolver) beginLocked(a netip.Addr) (*call, error) {
	if r.closed {
		return nil, ErrClosed
	}
	if geo, found := r.cachedLocked(a); found {
		r.hits.Add(1)
		c := &call{done: make(chan struct{}), geo: geo}
		if geo == nil {
			c.err = fmt.Errorf("%w: remembered failure", ErrLookupFailed)
		}
		close(c.done)
		return c, nil
	}
	r.misses.Add(1)
	if c, ok := r.inflight[a]; ok {
		return c, nil
	}
	if len(r.inflight) >= r.cfg.MaxInflight {
		r.dropped.Add(1)
		return nil, ErrBusy
	}
	c := &call{done: make(chan struct{})}
	r.inflight[a] = c
	r.wg.Add(1) // under r.mu and !closed: Close cannot be waiting yet
	go r.run(a, c)
	return c, nil
}

func (r *Resolver) run(a netip.Addr, c *call) {
	defer r.wg.Done()
	r.fetches.Add(1)
	geo, class := r.fetch(a)
	r.mu.Lock()
	if class == "" {
		c.geo = geo
		r.storeLocked(a, geo)
	} else {
		c.err = fmt.Errorf("%w: %s", ErrLookupFailed, class)
		r.failures.Add(1)
		if r.ctx.Err() == nil { // a shutdown is not the service's fault: do not remember it
			r.storeLocked(a, nil)
		}
	}
	delete(r.inflight, a)
	r.mu.Unlock()
	if class != "" && r.ctx.Err() == nil {
		// Class only: the error text of net/http carries the URL, which may carry a key.
		r.logger.Warn("geoip: lookup failed", slog.String("class", class))
	}
	close(c.done)
}

// expand puts the escaped address into the template. The address is a netip.Addr rendered
// by the standard library, so it holds only hex digits, '.' and ':'; it is escaped anyway,
// for the place it lands in (query or path), so that no future format can break out.
func expand(tmpl string, a netip.Addr) string {
	s := a.String()
	cut := strings.IndexAny(tmpl, "?#")
	if cut < 0 {
		return strings.ReplaceAll(tmpl, placeholder, url.PathEscape(s))
	}
	return strings.ReplaceAll(tmpl[:cut], placeholder, url.PathEscape(s)) +
		strings.ReplaceAll(tmpl[cut:], placeholder, url.QueryEscape(s))
}

// fetch asks the service. It returns the sanitised answer, or a failure class ("timeout",
// "network", "status", "too_large", "decode", "rejected", "shutdown").
func (r *Resolver) fetch(a netip.Addr) (map[string]any, string) {
	ctx, cancel := context.WithTimeout(r.ctx, r.cfg.Timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, expand(r.tmpl, a), nil)
	if err != nil {
		return nil, "rejected"
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "Aedes-GeoIP/1")
	resp, err := r.client.Do(req)
	if err != nil {
		return nil, classify(ctx, r.ctx, err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
		return nil, "status"
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, r.cfg.MaxResponseBytes+1))
	if err != nil {
		return nil, classify(ctx, r.ctx, err)
	}
	if int64(len(body)) > r.cfg.MaxResponseBytes {
		return nil, "too_large"
	}
	var raw map[string]any
	if err := json.Unmarshal(body, &raw); err != nil || raw == nil {
		return nil, "decode"
	}
	// ip-api style answers report a failure with a 200: do not cache them as locations.
	if s, ok := raw["status"].(string); ok && strings.EqualFold(s, "fail") {
		return nil, "status"
	}
	out := sanitize(raw)
	if len(out) == 0 {
		return nil, "decode"
	}
	return out, ""
}

func classify(reqCtx, parent context.Context, err error) string {
	switch {
	case parent.Err() != nil:
		return "shutdown"
	case errors.Is(err, context.DeadlineExceeded) || reqCtx.Err() != nil:
		return "timeout"
	default:
		return "network"
	}
}

// dialControl refuses the destinations that are never a geo service: unspecified, multicast
// and link-local addresses (the latter hold the cloud metadata endpoint).
func dialControl(_ context.Context, network, address string, _ syscall.RawConn) error {
	if network != "tcp4" && network != "tcp6" {
		return errors.New("geoip: destination rejected")
	}
	ap, err := netip.ParseAddrPort(address)
	if err != nil {
		return errors.New("geoip: destination rejected")
	}
	ip := ap.Addr().WithZone("")
	if ip.Is4In6() {
		ip = ip.Unmap()
	}
	if ip.IsUnspecified() || ip.IsMulticast() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip == netip.AddrFrom4([4]byte{100, 100, 100, 200}) {
		return errors.New("geoip: destination rejected")
	}
	return nil
}

// sanitize keeps the scalar members of the answer: strings (cleaned, bounded), finite
// numbers and booleans. Nested objects and arrays are dropped, keys are bounded and
// restricted to a safe alphabet, and at most maxResultKeys members are kept (in key order,
// so the choice is deterministic).
func sanitize(raw map[string]any) map[string]any {
	keys := make([]string, 0, len(raw))
	for k := range raw {
		if validKey(k) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	out := make(map[string]any, len(keys))
	for _, k := range keys {
		if len(out) >= maxResultKeys {
			break
		}
		switch v := raw[k].(type) {
		case string:
			if s := cleanText(v, maxValueRunes); s != "" {
				out[k] = s
			}
		case float64:
			if !math.IsNaN(v) && !math.IsInf(v, 0) {
				out[k] = v
			}
		case bool:
			out[k] = v
		}
	}
	return out
}

func validKey(k string) bool {
	if k == "" || len(k) > maxKeyLen {
		return false
	}
	for _, c := range k {
		ok := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-' || c == '.'
		if !ok {
			return false
		}
	}
	return true
}

// cleanText drops control, format (bidi overrides, zero-width) and separator characters,
// bounds the length in runes and trims the ends.
func cleanText(s string, maxRunes int) string {
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "")
	}
	var b strings.Builder
	n := 0
	for _, c := range s {
		if n >= maxRunes {
			break
		}
		switch {
		case c == ' ':
			b.WriteRune(c)
		case unicode.IsControl(c) || unicode.Is(unicode.Cf, c) || unicode.Is(unicode.Z, c) || c == '�':
			continue
		default:
			b.WriteRune(c)
		}
		n++
	}
	return strings.TrimSpace(b.String())
}

func cloneResult(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}
