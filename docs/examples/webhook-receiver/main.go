// Command webhook-receiver is a minimal receiver for the signed webhooks of Aedes
// (webhook.url in config.yaml). It is a reference for your own integration, not a service
// to deploy as it is: it verifies the delivery and logs it.
//
// Run it:
//
//	WEBHOOK_SECRET=<the value of webhook.secret> go run .
//
// and point Aedes at it (config.yaml):
//
//	webhook:
//	  enabled: true
//	  url: http://127.0.0.1:8081/aedes
//	  allow_private_networks: true   # the receiver is on loopback/LAN: refused by default
//	  # secret: provided by AEDES_WEBHOOK_SECRET
//
// Environment:
//
//	WEBHOOK_SECRET  required. The webhook.secret of Aedes. During a rotation, list the new
//	                and the old value separated by commas: a delivery is accepted when it
//	                matches any of them.
//	LISTEN_ADDR     address to listen on (default 127.0.0.1:8081).
//
// What a delivery looks like (the OpenAPI document served at /api/v1/docs by a running
// Aedes describes every event): POST with a JSON body {event, event_id, api_version, data},
// the headers X-Aedes-Event, X-Aedes-Delivery and
//
//	X-Aedes-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>." + raw body)>
//
// The signature covers the exact bytes of the body: verify before parsing, never over a
// re-encoded JSON value. The headers are NOT signed: take the event name and the id to
// deduplicate on (event_id, identical on every retry of one event) from the signed body. The module uses the standard library only and does not import
// Aedes: copy it where you need it.
package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Names and limits of the delivery contract.
const (
	// SignatureHeader carries "t=<unix>,v1=<hex>[,v1=<hex>...]".
	SignatureHeader = "X-Aedes-Signature"
	// EventHeader and DeliveryHeader repeat the event name and the event_id of the body.
	// They are not covered by the signature, so they are only cross-checked against the
	// signed body, never trusted on their own.
	EventHeader    = "X-Aedes-Event"
	DeliveryHeader = "X-Aedes-Delivery"

	// Tolerance is the replay window: a timestamp farther than this from now is refused.
	Tolerance = 300 * time.Second
	// MaxBodyBytes bounds what the receiver reads. Aedes events are a few KiB.
	MaxBodyBytes = 256 << 10
	// maxSignatures bounds the v1 entries examined (one per secret during a rotation).
	maxSignatures = 8
	// minSecretBytes mirrors the minimum Aedes enforces on webhook.secret.
	minSecretBytes = 16
)

// Reasons a signature is refused. They are logged; the sender only ever sees a 401.
var (
	ErrSignatureMissing = errors.New("signature header missing")
	ErrSignatureFormat  = errors.New("malformed signature header")
	ErrSignatureStale   = errors.New("signature timestamp outside the tolerance window")
	ErrSignatureInvalid = errors.New("signature mismatch")
)

// sign returns hex(HMAC-SHA256(secret, "<t>." + body)).
func sign(secret, body []byte, t int64) []byte {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(strconv.FormatInt(t, 10)))
	mac.Write([]byte{'.'})
	mac.Write(body)
	return mac.Sum(nil)
}

// VerifySignature checks header against the raw body. It accepts when the timestamp is
// within tolerance of now and any v1 entry matches the MAC of any secret. MACs are compared
// with hmac.Equal and the loops never exit early, so the time taken does not tell which
// secret or entry matched.
func VerifySignature(header string, body []byte, secrets [][]byte, now time.Time, tolerance time.Duration) error {
	if header == "" {
		return ErrSignatureMissing
	}
	var (
		t     int64
		haveT bool
		macs  [][]byte
	)
	for _, part := range strings.Split(header, ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			return ErrSignatureFormat
		}
		switch k {
		case "t":
			n, err := strconv.ParseInt(v, 10, 64)
			if err != nil || haveT {
				return ErrSignatureFormat
			}
			t, haveT = n, true
		case "v1":
			m, err := hex.DecodeString(v)
			if err != nil || len(macs) == maxSignatures {
				return ErrSignatureFormat
			}
			macs = append(macs, m)
		default:
			// Unknown keys (v2=, ...) are ignored: a later scheme can be added alongside v1.
		}
	}
	if !haveT || len(macs) == 0 {
		return ErrSignatureFormat
	}
	if d := now.Sub(time.Unix(t, 0)); d > tolerance || d < -tolerance {
		return ErrSignatureStale
	}
	matched := false
	for _, secret := range secrets {
		want := sign(secret, body, t)
		for _, m := range macs {
			if hmac.Equal(m, want) {
				matched = true
			}
		}
	}
	if !matched {
		return ErrSignatureInvalid
	}
	return nil
}

// Event is the envelope of every delivery. Data differs per event; see the webhook
// section of the Aedes OpenAPI document (/api/v1/docs on a running server).
type Event struct {
	Event      string          `json:"event"`
	EventID    string          `json:"event_id"`
	APIVersion string          `json:"api_version"`
	Data       json.RawMessage `json:"data"`
}

// Receiver is the http.Handler of the webhook endpoint.
type Receiver struct {
	// Secrets are the accepted webhook secrets (more than one only while rotating).
	Secrets [][]byte
	// Handle is called with every verified event; a non-nil error answers 500 so that
	// Aedes retries. ev.EventID, from the signed body, is the same on every retry of one
	// event: deduplicate on it (delivery is at least once), so that Handle is idempotent.
	Handle func(ctx context.Context, ev Event) error
	// Now defaults to time.Now.
	Now func() time.Time
	// Logger defaults to slog.Default().
	Logger *slog.Logger
}

func (rc *Receiver) now() time.Time {
	if rc.Now != nil {
		return rc.Now()
	}
	return time.Now()
}

func (rc *Receiver) logger() *slog.Logger {
	if rc.Logger != nil {
		return rc.Logger
	}
	return slog.Default()
}

// ServeHTTP answers 204 for an accepted delivery (any 2xx counts for Aedes), 401 for a
// missing, wrong or expired signature, 413 for a body over MaxBodyBytes, 405 for a method
// other than POST, 400 for a body that is not an event (no event name or no event_id) or
// whose X-Aedes-Event / X-Aedes-Delivery header disagrees with it. A 4xx other than 408/425/429 is a permanent failure for Aedes (no retry);
// 5xx and 429 are retried.
func (rc *Receiver) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Until the signature is verified the header is only a label for the log.
	log := rc.logger().With(slog.String("delivery_header", scrubID(r.Header.Get(DeliveryHeader))))
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	// Refuse before reading anything when there is no signature to check.
	sig := r.Header.Get(SignatureHeader)
	if sig == "" {
		log.Warn("delivery refused", slog.Any("reason", ErrSignatureMissing))
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if r.ContentLength > MaxBodyBytes {
		http.Error(w, "payload too large", http.StatusRequestEntityTooLarge)
		return
	}
	// The raw bytes are what was signed: keep them as they arrived.
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxBodyBytes))
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			http.Error(w, "payload too large", http.StatusRequestEntityTooLarge)
			return
		}
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if err := VerifySignature(sig, body, rc.Secrets, rc.now(), Tolerance); err != nil {
		log.Warn("delivery refused", slog.Any("reason", err))
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	var ev Event
	dec := json.NewDecoder(bytes.NewReader(body))
	if err := dec.Decode(&ev); err != nil || ev.Event == "" || ev.EventID == "" {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	// The headers are covered by nothing: the signed body is the source of truth, and a
	// header that disagrees with it means the request was tampered with or is not ours.
	if h := r.Header.Get(EventHeader); h != "" && h != ev.Event {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if h := r.Header.Get(DeliveryHeader); h != "" && h != ev.EventID {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if rc.Handle != nil {
		if err := rc.Handle(r.Context(), ev); err != nil {
			log.Error("handler failed", slog.String("event", ev.Event), slog.Any("error", err))
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// scrubID keeps a delivery id short and printable for the logs.
func scrubID(s string) string {
	if len(s) > 64 {
		s = s[:64]
	}
	return strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return '_'
		}
		return r
	}, s)
}

// logEvent is the Handle of main: it logs what happened and nothing sensitive.
func logEvent(log *slog.Logger) func(context.Context, Event) error {
	return func(ctx context.Context, ev Event) error {
		var d struct {
			RoomID   string `json:"room_id"`
			PeerName string `json:"peer_name"`
			Reason   string `json:"reason"`
		}
		_ = json.Unmarshal(ev.Data, &d) // fields differ per event; absent ones stay empty
		log.LogAttrs(ctx, slog.LevelInfo, "webhook event",
			slog.String("event", ev.Event), slog.String("event_id", scrubID(ev.EventID)),
			slog.String("room_id", scrubID(d.RoomID)), slog.String("reason", scrubID(d.Reason)))
		return nil
	}
}

// parseSecrets splits a comma-separated list and refuses values shorter than minSecretBytes.
func parseSecrets(list string) ([][]byte, error) {
	var out [][]byte
	for _, s := range strings.Split(list, ",") {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if len(s) < minSecretBytes {
			return nil, fmt.Errorf("a secret is shorter than %d bytes", minSecretBytes)
		}
		out = append(out, []byte(s))
	}
	if len(out) == 0 {
		return nil, errors.New("WEBHOOK_SECRET is required")
	}
	return out, nil
}

// newServer builds the http.Server with timeouts: a receiver must not hold a connection open
// for a client that stops sending.
func newServer(addr string, h http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           h,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}
}

// serve runs srv on ln until ctx ends, then stops it gracefully (in-flight deliveries finish,
// within 10 s). It returns nil after a clean shutdown.
func serve(ctx context.Context, srv *http.Server, ln net.Listener) error {
	errc := make(chan error, 1)
	go func() { errc <- srv.Serve(ln) }()
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}
	sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(sctx); err != nil {
		return fmt.Errorf("shutdown: %w", err)
	}
	if err := <-errc; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func run(ctx context.Context, getenv func(string) string, logger *slog.Logger) error {
	secrets, err := parseSecrets(getenv("WEBHOOK_SECRET"))
	if err != nil {
		return err
	}
	addr := getenv("LISTEN_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8081"
	}
	mux := http.NewServeMux()
	mux.Handle("/aedes", &Receiver{Secrets: secrets, Handle: logEvent(logger), Logger: logger})
	ln, err := new(net.ListenConfig).Listen(ctx, "tcp", addr)
	if err != nil {
		return fmt.Errorf("listen: %w", err)
	}
	logger.Info("webhook receiver listening", slog.String("addr", ln.Addr().String()), slog.String("path", "/aedes"))
	return serve(ctx, newServer(addr, mux), ln)
}

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Getenv, logger); err != nil {
		logger.Error("webhook-receiver stopped", slog.Any("error", err))
		stop()
		os.Exit(1)
	}
}
