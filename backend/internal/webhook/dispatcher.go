package webhook

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
)

// Dispatcher delivers webhook events to one receiver ([04] webhooks, [01] Fix 12).
//
// Emit never blocks: it marshals the body, puts it in a bounded queue (drop-oldest, D-03)
// and returns, so a slow or hung receiver can never delay a room hub (R13). Workers (owned by
// the dispatcher, ended by Close or by the parent context) pull from the queue and run the
// attempts of one delivery: 5 s per attempt, at most MaxAttempts attempts, exponential
// backoff 1/4/16/64/256 s with +-20 % jitter, Retry-After honoured up to one hour.
//
// Ordering: deliveries start in FIFO order but, with more than one worker and retries, they
// are not guaranteed to arrive in order; receivers use the timestamp and X-Aedes-Delivery.
type Dispatcher struct {
	cfg    Config
	url    string
	host   string // for logs: the URL itself may carry a secret path
	events map[string]bool
	guard  *guard
	client *http.Client
	logger *slog.Logger

	queue chan *delivery

	cancel context.CancelFunc
	wg     sync.WaitGroup

	mu          sync.Mutex
	outstanding int           // queued + in flight
	idle        chan struct{} // closed when outstanding returns to 0; nil while idle
	drainOnce   sync.Once
	drain       chan struct{} // closed by Flush: no new intake, backoff waits are abandoned
	closed      bool

	disabled atomic.Bool // set by a 410 until restart

	// depthMu makes reading len(queue) and setting the gauge one step, so a goroutine that read
	// an older length cannot overwrite a newer value (the gauge would stay stale after a flush).
	depthMu sync.Mutex
}

// Defaults of the delivery policy ([04], [01] 6.3).
const (
	DefaultAttemptTimeout = 5 * time.Second
	DefaultMaxAttempts    = 6
	DefaultQueueSize      = 1000
	DefaultWorkers        = 4
	// MaxRetryAfter caps the Retry-After a receiver can impose.
	MaxRetryAfter = time.Hour
	// maxResponseBytes bounds what is read (and discarded) from a response.
	maxResponseBytes = 64 << 10
	maxBackoff       = 256 * time.Second
	jitterFraction   = 0.2
)

// DefaultUserAgent is the User-Agent when Config.UserAgent is empty ([04]).
const DefaultUserAgent = "Aedes-Webhook/1"

// Clock is the time source of the retry schedule and of the signature timestamp.
type Clock interface {
	Now() time.Time
	After(d time.Duration) <-chan time.Time
}

type realClock struct{}

func (realClock) Now() time.Time                         { return time.Now() }
func (realClock) After(d time.Duration) <-chan time.Time { return time.After(d) }

// Metrics is the observability port (observability.Metrics satisfies it). Outcomes: ok,
// retry, failed, dropped.
type Metrics interface {
	WebhookDelivery(event, outcome string)
	SetWebhookQueueDepth(n int)
}

// Config configures a Dispatcher. Zero values take the defaults above.
type Config struct {
	// URL is the receiver (http or https, no credentials).
	URL string
	// Secrets sign every delivery; more than one means a rotation in progress (one v1= each).
	Secrets []config.Secret
	// Events are the enabled events (AllEvents names); others are never sent.
	Events []string

	Timeout     time.Duration
	MaxAttempts int
	QueueSize   int
	Workers     int

	// AllowPrivate lets the receiver sit on a private network
	// (webhook.allow_private_networks). Unspecified, multicast, link-local and
	// cloud-metadata addresses stay refused either way.
	AllowPrivate bool
	// UserAgent defaults to DefaultUserAgent.
	UserAgent string

	// Injection points (nil = production).
	Clock    Clock
	Rand     func() float64 // uniform in [0,1): jitter
	Metrics  Metrics
	Logger   *slog.Logger
	Resolver resolver
	// Transport replaces the guarded transport (tests only: it bypasses the SSRF guard).
	Transport http.RoundTripper
}

// FromConfig maps the webhook section of config.yaml.
func FromConfig(c config.WebhookConfig) Config {
	return Config{
		URL: c.URL, Secrets: []config.Secret{c.Secret}, Events: c.Events,
		Timeout: c.Timeout.Std(), MaxAttempts: c.MaxAttempts, QueueSize: c.QueueSize, Workers: c.Workers,
		AllowPrivate: c.AllowPrivateNetworks,
	}
}

// New validates cfg, starts the workers and returns the dispatcher. The workers end when
// ctx is cancelled or on Close.
func New(ctx context.Context, cfg Config) (*Dispatcher, error) {
	if cfg.Timeout <= 0 {
		cfg.Timeout = DefaultAttemptTimeout
	}
	if cfg.MaxAttempts <= 0 {
		cfg.MaxAttempts = DefaultMaxAttempts
	}
	if cfg.QueueSize <= 0 {
		cfg.QueueSize = DefaultQueueSize
	}
	if cfg.Workers <= 0 {
		cfg.Workers = DefaultWorkers
	}
	if cfg.UserAgent == "" {
		cfg.UserAgent = DefaultUserAgent
	}
	if cfg.Clock == nil {
		cfg.Clock = realClock{}
	}
	if cfg.Rand == nil {
		cfg.Rand = rand.Float64 // #nosec G404 -- retry jitter, not a security value
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.DiscardHandler)
	}
	g := &guard{resolver: cfg.Resolver, allowPrivate: cfg.AllowPrivate}
	if g.resolver == nil {
		g.resolver = net.DefaultResolver
	}
	u, err := g.checkURL(cfg.URL)
	if err != nil {
		return nil, err
	}
	hasSecret := false
	for _, s := range cfg.Secrets {
		hasSecret = hasSecret || s.IsSet()
	}
	if !hasSecret {
		return nil, errors.New("webhook: a signing secret is required")
	}
	events := make(map[string]bool, len(cfg.Events))
	for _, e := range cfg.Events {
		if !IsKnownEvent(e) {
			return nil, errors.New("webhook: unknown event in the enabled list")
		}
		events[e] = true
	}

	rt := cfg.Transport
	if rt == nil {
		rt = &http.Transport{
			DialContext:            g.DialContext,
			Proxy:                  nil, // never the environment proxy: it would bypass the guard
			DisableKeepAlives:      true,
			TLSHandshakeTimeout:    cfg.Timeout,
			ResponseHeaderTimeout:  cfg.Timeout,
			MaxResponseHeaderBytes: 64 << 10,
		}
	}
	d := &Dispatcher{
		cfg: cfg, url: u.String(), host: u.Hostname(), events: events, guard: g, logger: cfg.Logger,
		client: &http.Client{
			Transport:     rt,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		queue: make(chan *delivery, cfg.QueueSize),
		drain: make(chan struct{}),
	}
	wctx, cancel := context.WithCancel(ctx)
	d.cancel = cancel
	for i := 0; i < cfg.Workers; i++ {
		d.wg.Add(1)
		go d.worker(wctx)
	}
	return d, nil
}

// delivery is one event on its way: the raw body is fixed at Emit time and never changes.
type delivery struct {
	event string
	id    string
	body  []byte
}

// Enabled reports whether event is in the enabled list.
func (d *Dispatcher) Enabled(event string) bool { return d.events[event] }

// Emit queues the event for delivery and returns at once. It reports whether the event was
// queued: false when the event is not enabled, the endpoint is disabled (410), the dispatcher
// is flushing or closed, or the body cannot be built. When the queue is full the oldest
// pending delivery is dropped to make room (counted as outcome "dropped").
func (d *Dispatcher) Emit(p Payload) bool {
	if p == nil || !d.events[p.EventName()] {
		return false
	}
	name := p.EventName()
	if d.disabled.Load() || d.refusing() {
		d.count(name, "dropped")
		return false
	}
	id := logging.NewID()
	body, err := BuildBody(id, p)
	if err != nil {
		d.logger.Error("webhook payload not built", slog.String("event", name), slog.String("error", err.Error()))
		return false
	}
	it := &delivery{event: name, id: id, body: body}
	d.begin()
	for {
		select {
		case d.queue <- it:
			d.depth()
			return true
		default:
		}
		select { // full: make room by dropping the oldest, then retry the send
		case old := <-d.queue:
			d.count(old.event, "dropped")
			d.logger.Warn("webhook queue full: oldest delivery dropped",
				slog.String("event", old.event), slog.String("delivery", old.id))
			d.end()
		default:
		}
	}
}

func (d *Dispatcher) refusing() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.closed
}

func (d *Dispatcher) begin() {
	d.mu.Lock()
	if d.outstanding == 0 {
		d.idle = make(chan struct{})
	}
	d.outstanding++
	d.mu.Unlock()
}

func (d *Dispatcher) end() {
	d.mu.Lock()
	d.outstanding--
	if d.outstanding == 0 {
		close(d.idle)
		d.idle = nil
	}
	d.mu.Unlock()
}

func (d *Dispatcher) depth() {
	if d.cfg.Metrics != nil {
		d.depthMu.Lock()
		d.cfg.Metrics.SetWebhookQueueDepth(len(d.queue))
		d.depthMu.Unlock()
	}
}

func (d *Dispatcher) count(event, outcome string) {
	if d.cfg.Metrics != nil {
		d.cfg.Metrics.WebhookDelivery(event, outcome)
	}
}

// Flush is the shutdown step: it stops accepting events, gives the queued and in-flight
// deliveries until ctx ends, and abandons the waits between retries (an event that already
// failed once is not retried during the flush). It returns ctx.Err() when work was left.
// Call Close afterwards to stop the workers.
func (d *Dispatcher) Flush(ctx context.Context) error {
	d.mu.Lock()
	d.closed = true
	d.drainOnce.Do(func() { close(d.drain) })
	idle := d.idle
	d.mu.Unlock()
	if idle == nil {
		return nil
	}
	select {
	case <-idle:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Close stops the workers (aborting attempts in flight) and waits for them. Idempotent.
// Deliveries still queued are discarded and counted as dropped.
func (d *Dispatcher) Close() {
	d.mu.Lock()
	d.closed = true
	d.drainOnce.Do(func() { close(d.drain) })
	d.mu.Unlock()
	d.cancel()
	d.wg.Wait()
	discarded := 0
	for {
		select {
		case it := <-d.queue:
			d.count(it.event, "dropped")
			d.end()
			discarded++
		default:
			d.depth()
			if discarded > 0 {
				d.logger.Warn("webhook dispatcher closed with deliveries still queued: they are dropped",
					slog.Int("discarded", discarded))
			}
			return
		}
	}
}

func (d *Dispatcher) worker(ctx context.Context) {
	defer d.wg.Done()
	for {
		if ctx.Err() != nil {
			return // closing: what is still queued is discarded (and counted) by Close
		}
		select {
		case <-ctx.Done():
			return
		case it := <-d.queue:
			d.depth()
			d.deliver(ctx, it)
			d.end()
		}
	}
}

type outcome int

const (
	outOK outcome = iota
	outRetry
	outPermanent
	outGone
)

type result struct {
	out        outcome
	status     int
	retryAfter time.Duration
	reason     string // for logs: a classification, never a URL or an address
}

// deliver runs the attempts of one delivery.
func (d *Dispatcher) deliver(ctx context.Context, it *delivery) {
	for attempt := 1; ; attempt++ {
		if d.disabled.Load() {
			d.count(it.event, "dropped")
			return
		}
		res := d.attempt(ctx, it)
		log := d.logger.With(slog.String("event", it.event), slog.String("delivery", it.id),
			slog.Int("attempt", attempt), slog.String("host", d.host))
		// Every outcome is logged before it is counted, so a reader that sees the count (metrics,
		// tests) also sees the log line.
		switch res.out {
		case outOK:
			log.Debug("webhook delivered", slog.Int("status", res.status))
			d.count(it.event, "ok")
			return
		case outGone:
			d.disabled.Store(true)
			log.Error("webhook endpoint answered 410 Gone: deliveries disabled until restart")
			d.count(it.event, "failed")
			return
		case outPermanent:
			log.Warn("webhook delivery failed permanently", slog.Int("status", res.status), slog.String("reason", res.reason))
			d.count(it.event, "failed")
			return
		}
		if attempt >= d.cfg.MaxAttempts {
			log.Warn("webhook delivery gave up", slog.Int("status", res.status), slog.String("reason", res.reason))
			d.count(it.event, "failed")
			return
		}
		delay := d.delay(attempt, res.retryAfter)
		log.Info("webhook delivery will be retried", slog.Int("status", res.status), slog.String("reason", res.reason),
			slog.Duration("in", delay))
		d.count(it.event, "retry")
		if !d.wait(ctx, delay) {
			log.Warn("webhook retry abandoned: shutting down")
			d.count(it.event, "failed")
			return
		}
	}
}

// delay is the wait after failed attempt n (1-based): 1, 4, 16, 64, 256 s (then 256 s) with
// +-20 % jitter, or the receiver's Retry-After (capped at one hour) when it asks for longer.
func (d *Dispatcher) delay(attempt int, retryAfter time.Duration) time.Duration {
	base := time.Second
	for i := 1; i < attempt && base < maxBackoff; i++ {
		base *= 4
	}
	if base > maxBackoff {
		base = maxBackoff
	}
	j := 1 + jitterFraction*(2*d.cfg.Rand()-1)
	delay := time.Duration(float64(base) * j)
	if retryAfter > MaxRetryAfter {
		retryAfter = MaxRetryAfter
	}
	if retryAfter > delay {
		delay = retryAfter
	}
	return delay
}

// wait sleeps on the injected clock; false when the dispatcher is closing or flushing.
func (d *Dispatcher) wait(ctx context.Context, delay time.Duration) bool {
	select {
	case <-d.cfg.Clock.After(delay):
		return true
	case <-ctx.Done():
		return false
	case <-d.drain:
		return false
	}
}

// attempt performs one POST. The destination is vetted again here (shape) and at connection
// time (resolved addresses).
func (d *Dispatcher) attempt(parent context.Context, it *delivery) result {
	if _, err := d.guard.checkURL(d.url); err != nil {
		return result{out: outPermanent, reason: rejectionReason(err)}
	}
	ctx, cancel := context.WithTimeout(parent, d.cfg.Timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, d.url, bytes.NewReader(it.body))
	if err != nil {
		return result{out: outPermanent, reason: "request"}
	}
	now := d.cfg.Clock.Now()
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", d.cfg.UserAgent)
	req.Header.Set("X-Aedes-Event", it.event)
	req.Header.Set("X-Aedes-Delivery", it.id)
	req.Header.Set(SignatureHeader, SignatureValue(now.Unix(), it.body, d.cfg.Secrets...))

	resp, err := d.client.Do(req) // #nosec G704 -- the URL is operator configuration, vetted by guard on every attempt
	if err != nil {
		if reason := rejectionReason(err); reason != "" {
			return result{out: outPermanent, reason: reason}
		}
		return result{out: outRetry, reason: classifyNetErr(err)}
	}
	defer func() { _ = resp.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxResponseBytes))

	res := result{status: resp.StatusCode}
	switch s := resp.StatusCode; {
	case s >= 200 && s < 300:
		res.out = outOK
	case s == http.StatusGone:
		res.out = outGone
	case s == http.StatusRequestTimeout, s == http.StatusTooEarly, s == http.StatusTooManyRequests, s >= 500:
		res.out = outRetry
		res.retryAfter = parseRetryAfter(resp.Header.Get("Retry-After"), now)
		res.reason = "status"
	default: // other 4xx, and 3xx (redirects are never followed)
		res.out = outPermanent
		res.reason = "status"
	}
	return res
}

func rejectionReason(err error) string {
	var r *rejection
	if errors.As(err, &r) {
		return r.reason
	}
	return ""
}

func classifyNetErr(err error) string {
	var ne net.Error
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.As(err, &ne) && ne.Timeout():
		return "timeout"
	case errors.Is(err, context.Canceled):
		return "canceled"
	}
	var ue *url.Error
	if errors.As(err, &ue) {
		return "network"
	}
	return "network"
}

// parseRetryAfter reads delta-seconds or an HTTP date; 0 when absent or invalid.
func parseRetryAfter(v string, now time.Time) time.Duration {
	if v == "" {
		return 0
	}
	if n, err := strconv.ParseInt(v, 10, 64); err == nil {
		if n <= 0 {
			return 0
		}
		if n > int64(MaxRetryAfter/time.Second) {
			return MaxRetryAfter
		}
		return time.Duration(n) * time.Second
	}
	if t, err := http.ParseTime(v); err == nil {
		if d := t.Sub(now); d > 0 {
			return min(d, MaxRetryAfter)
		}
	}
	return 0
}
