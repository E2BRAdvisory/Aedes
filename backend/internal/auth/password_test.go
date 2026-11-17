package auth

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"
)

// t09Cost keeps bcrypt fast in tests.
const t09Cost = bcrypt.MinCost

type t09Clock struct {
	mu sync.Mutex
	t  time.Time
}

func newT09Clock() *t09Clock { return &t09Clock{t: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)} }

func (c *t09Clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *t09Clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

func t09Hash(t *testing.T, pw string) []byte {
	t.Helper()
	h, err := HashPassword([]byte(pw), t09Cost)
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	return h
}

const t09Wait = 5 * time.Second

func t09Recv[T any](t *testing.T, ch <-chan T, what string) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(t09Wait):
		t.Fatalf("timeout waiting for %s", what)
		panic("unreachable")
	}
}

// t09Goroutines waits for the goroutine count to fall back to at most base.
func t09Goroutines(t *testing.T, base int) {
	t.Helper()
	deadline := time.Now().Add(t09Wait)
	for {
		n := runtime.NumGoroutine()
		if n <= base {
			return
		}
		if time.Now().After(deadline) {
			buf := make([]byte, 1<<16)
			buf = buf[:runtime.Stack(buf, true)]
			t.Fatalf("goroutines left: %d > %d\n%s", n, base, buf)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestHashPassword(t *testing.T) {
	long72 := strings.Repeat("a", MaxPasswordBytes)
	tests := []struct {
		name    string
		pw      string
		wantErr error
		anyErr  bool
	}{
		{name: "ok", pw: "correct horse"},
		{name: "72 bytes", pw: long72},
		{name: "73 bytes", pw: long72 + "b", wantErr: ErrPasswordTooLong},
		{name: "128 bytes", pw: strings.Repeat("x", 128), wantErr: ErrPasswordTooLong},
		{name: "empty", pw: "", anyErr: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			h, err := HashPassword([]byte(tc.pw), t09Cost)
			switch {
			case tc.wantErr != nil:
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("err = %v, want %v", err, tc.wantErr)
				}
			case tc.anyErr:
				if err == nil {
					t.Fatal("expected an error")
				}
			default:
				if err != nil {
					t.Fatal(err)
				}
				if !VerifyPassword(h, []byte(tc.pw)) {
					t.Fatal("hash does not verify")
				}
			}
		})
	}
	t.Run("cost out of range falls back to the default", func(t *testing.T) {
		if testing.Short() {
			t.Skip("default cost is slow")
		}
		h, err := HashPassword([]byte("pw"), 99)
		if err != nil {
			t.Fatal(err)
		}
		if c, _ := bcrypt.Cost(h); c != DefaultBcryptCost {
			t.Fatalf("cost = %d", c)
		}
	})
}

func TestVerifyPassword(t *testing.T) {
	long72 := strings.Repeat("a", MaxPasswordBytes)
	h72 := t09Hash(t, long72)
	h := t09Hash(t, "s3cret")
	tests := []struct {
		name string
		hash []byte
		pw   string
		want bool
	}{
		{"match", h, "s3cret", true},
		{"mismatch", h, "s3creT", false},
		{"empty password", h, "", false},
		{"malformed hash", []byte("not a hash"), "s3cret", false},
		{"nil hash", nil, "s3cret", false},
		{"72 bytes match", h72, long72, true},
		// bcrypt alone would truncate and report a match here.
		{"73 bytes sharing the 72-byte prefix", h72, long72 + "x", false},
		{"128 bytes sharing the prefix", h72, long72 + strings.Repeat("y", 56), false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := VerifyPassword(tc.hash, []byte(tc.pw)); got != tc.want {
				t.Fatalf("VerifyPassword = %v, want %v", got, tc.want)
			}
		})
	}
	// The premise of the guard: plain bcrypt ignores the bytes after the 72nd.
	if bcrypt.CompareHashAndPassword(h72, []byte(long72+"x")) != nil {
		t.Log("bcrypt no longer truncates: the length guard of VerifyPassword is now belt and braces")
	}
}

// t09Block submits a job that occupies a worker until release is closed.
func t09Block(t *testing.T, p *BcryptWorkerPool, started chan<- struct{}, release <-chan struct{}) bool {
	t.Helper()
	return p.submit(poolJob{
		ctx: context.Background(),
		run: func() {
			started <- struct{}{}
			<-release
		},
		abort: func() {},
	})
}

func newT09Pool(t *testing.T, opts ...PoolOption) *BcryptWorkerPool {
	t.Helper()
	p := NewBcryptWorkerPool(context.Background(), append([]PoolOption{WithPoolCost(t09Cost)}, opts...)...)
	t.Cleanup(p.Close)
	return p
}

func TestBcryptPool(t *testing.T) {
	t.Run("verifies and reports on a pool goroutine, never on the caller", func(t *testing.T) {
		p := newT09Pool(t)
		hash := t09Hash(t, "pw-1")
		for _, tc := range []struct {
			pw   string
			want bool
		}{{"pw-1", true}, {"pw-2", false}, {"", false}, {strings.Repeat("p", 100), false}} {
			// done takes the lock the caller holds while Verify runs: a done
			// invoked synchronously inside Verify would deadlock here.
			var mu sync.Mutex
			res := make(chan bool, 1)
			mu.Lock()
			ok := p.Verify(context.Background(), hash, []byte(tc.pw), func(ok bool) {
				mu.Lock()
				defer mu.Unlock()
				res <- ok
			})
			mu.Unlock()
			if !ok {
				t.Fatal("job refused by an idle pool")
			}
			if got := t09Recv(t, res, "done"); got != tc.want {
				t.Fatalf("pw %q: ok = %v, want %v", tc.pw, got, tc.want)
			}
		}
	})

	t.Run("copies its inputs", func(t *testing.T) {
		p := newT09Pool(t, WithPoolWorkers(1), WithPoolQueue(4))
		started, release := make(chan struct{}, 1), make(chan struct{})
		t09Block(t, p, started, release)
		t09Recv(t, started, "blocker")
		hash, pw := t09Hash(t, "abc"), []byte("abc")
		res := make(chan bool, 1)
		if !p.Verify(context.Background(), hash, pw, func(ok bool) { res <- ok }) {
			t.Fatal("refused")
		}
		clear(pw) // the caller reuses its buffer while the job waits
		clear(hash)
		close(release)
		if !t09Recv(t, res, "done") {
			t.Fatal("the job saw the caller's buffers")
		}
	})

	t.Run("runs four jobs at once by default", func(t *testing.T) {
		p := newT09Pool(t)
		started, release := make(chan struct{}, 8), make(chan struct{})
		for range DefaultPoolWorkers {
			if !t09Block(t, p, started, release) {
				t.Fatal("refused")
			}
		}
		for range DefaultPoolWorkers {
			t09Recv(t, started, "concurrent worker")
		}
		close(release)
	})

	t.Run("saturation: false, no done call, never blocks", func(t *testing.T) {
		p := newT09Pool(t, WithPoolWorkers(2), WithPoolQueue(2))
		started, release := make(chan struct{}, 2), make(chan struct{})
		for range 2 {
			t09Block(t, p, started, release)
		}
		t09Recv(t, started, "worker 1")
		t09Recv(t, started, "worker 2")
		var calls atomic.Int32
		cb := func(bool) { calls.Add(1) }
		hash := t09Hash(t, "x")
		for i := range 2 {
			if !p.Verify(context.Background(), hash, []byte("x"), cb) {
				t.Fatalf("queue slot %d refused", i)
			}
		}
		begin := time.Now()
		if p.Verify(context.Background(), hash, []byte("x"), cb) {
			t.Fatal("a full queue accepted a job")
		}
		if d := time.Since(begin); d > time.Second {
			t.Fatalf("Verify blocked for %v", d)
		}
		if p.QueueLen() != 2 {
			t.Fatalf("QueueLen = %d", p.QueueLen())
		}
		close(release)
		deadline := time.Now().Add(t09Wait)
		for calls.Load() != 2 && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		time.Sleep(50 * time.Millisecond)
		if got := calls.Load(); got != 2 {
			t.Fatalf("done called %d times, want 2 (the refused job must not call it)", got)
		}
	})

	t.Run("context cancelled before execution: done(false), bcrypt not run", func(t *testing.T) {
		p := newT09Pool(t, WithPoolWorkers(1), WithPoolQueue(4))
		started, release := make(chan struct{}, 1), make(chan struct{})
		t09Block(t, p, started, release)
		t09Recv(t, started, "blocker")
		ctx, cancel := context.WithCancel(context.Background())
		res := make(chan bool, 2)
		// The password is right: done(true) would prove that bcrypt ran.
		if !p.Verify(ctx, t09Hash(t, "right"), []byte("right"), func(ok bool) { res <- ok }) {
			t.Fatal("refused")
		}
		cancel()
		close(release)
		if t09Recv(t, res, "done") {
			t.Fatal("cancelled job was executed")
		}
		select {
		case <-res:
			t.Fatal("done called twice")
		case <-time.After(50 * time.Millisecond):
		}
	})

	t.Run("already cancelled context", func(t *testing.T) {
		p := newT09Pool(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		res := make(chan bool, 1)
		if !p.Verify(ctx, t09Hash(t, "right"), []byte("right"), func(ok bool) { res <- ok }) {
			t.Fatal("refused")
		}
		if t09Recv(t, res, "done") {
			t.Fatal("cancelled job was executed")
		}
	})

	t.Run("nil context or callback is refused", func(t *testing.T) {
		p := newT09Pool(t)
		if p.Verify(nil, nil, nil, func(bool) {}) { //nolint:staticcheck // the point of the test
			t.Fatal("nil ctx accepted")
		}
		if p.Verify(context.Background(), nil, nil, nil) {
			t.Fatal("nil done accepted")
		}
	})

	t.Run("Close drains the queue with done(false) and stops the workers", func(t *testing.T) {
		base := runtime.NumGoroutine()
		p := NewBcryptWorkerPool(context.Background(), WithPoolWorkers(1), WithPoolQueue(8), WithPoolCost(t09Cost))
		started, release := make(chan struct{}, 1), make(chan struct{})
		t09Block(t, p, started, release)
		t09Recv(t, started, "blocker")
		res := make(chan bool, 8)
		hash := t09Hash(t, "right")
		for range 5 {
			if !p.Verify(context.Background(), hash, []byte("right"), func(ok bool) { res <- ok }) {
				t.Fatal("refused")
			}
		}
		closed := make(chan struct{})
		go func() { p.Close(); close(closed) }()
		for { // wait until Close has begun, so that the drain cannot race the release
			p.mu.RLock()
			begun := p.closed
			p.mu.RUnlock()
			if begun {
				break
			}
			time.Sleep(time.Millisecond)
		}
		close(release) // the running job finishes, then the worker drains the queue
		t09Recv(t, closed, "Close")
		for range 5 {
			if t09Recv(t, res, "drained done") {
				t.Fatal("a queued job ran after Close")
			}
		}
		if len(res) != 0 {
			t.Fatal("done called more than once")
		}
		if p.Verify(context.Background(), hash, []byte("right"), func(bool) {}) {
			t.Fatal("closed pool accepted a job")
		}
		p.Close() // idempotent
		t09Goroutines(t, base)
	})

	t.Run("parent context owns the pool", func(t *testing.T) {
		base := runtime.NumGoroutine()
		ctx, cancel := context.WithCancel(context.Background())
		p := NewBcryptWorkerPool(ctx, WithPoolCost(t09Cost))
		cancel()
		deadline := time.Now().Add(t09Wait)
		for p.Verify(context.Background(), t09Hash(t, "x"), []byte("x"), func(bool) {}) {
			if time.Now().After(deadline) {
				t.Fatal("pool still accepts jobs after its context was cancelled")
			}
			time.Sleep(5 * time.Millisecond)
		}
		p.Close()
		t09Goroutines(t, base)
	})

	t.Run("no goroutine left after Close", func(t *testing.T) {
		base := runtime.NumGoroutine()
		p := NewBcryptWorkerPool(context.Background(), WithPoolCost(t09Cost))
		res := make(chan bool, 3)
		for range 3 {
			p.Verify(context.Background(), t09Hash(t, "x"), []byte("x"), func(ok bool) { res <- ok })
		}
		for range 3 {
			t09Recv(t, res, "done")
		}
		p.Close()
		t09Goroutines(t, base)
	})

	t.Run("done exactly once per accepted job under concurrent Close", func(t *testing.T) {
		p := NewBcryptWorkerPool(context.Background(), WithPoolWorkers(4), WithPoolQueue(16), WithPoolCost(t09Cost))
		hash := t09Hash(t, "x")
		var accepted, done atomic.Int64
		var wg sync.WaitGroup
		for range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for range 50 {
					if p.Verify(context.Background(), hash, []byte("x"), func(bool) { done.Add(1) }) {
						accepted.Add(1)
					}
				}
			}()
		}
		time.Sleep(5 * time.Millisecond)
		var cwg sync.WaitGroup
		for range 3 {
			cwg.Add(1)
			go func() { defer cwg.Done(); p.Close() }()
		}
		wg.Wait()
		cwg.Wait()
		p.Close()
		if a, d := accepted.Load(), done.Load(); a != d {
			t.Fatalf("accepted %d jobs, done called %d times", a, d)
		}
	})

	t.Run("a panicking callback does not kill the worker", func(t *testing.T) {
		p := newT09Pool(t, WithPoolWorkers(1))
		p.Verify(context.Background(), t09Hash(t, "x"), []byte("x"), func(bool) { panic("boom") })
		res := make(chan bool, 1)
		if !p.Verify(context.Background(), t09Hash(t, "x"), []byte("x"), func(ok bool) { res <- ok }) {
			t.Fatal("refused")
		}
		if !t09Recv(t, res, "done after panic") {
			t.Fatal("wrong result")
		}
	})

	t.Run("Hash", func(t *testing.T) {
		p := newT09Pool(t)
		type out struct {
			h   []byte
			err error
		}
		res := make(chan out, 1)
		if !p.Hash(context.Background(), []byte("lock-pw"), func(h []byte, err error) { res <- out{h, err} }) {
			t.Fatal("refused")
		}
		o := t09Recv(t, res, "hash")
		if o.err != nil || !VerifyPassword(o.h, []byte("lock-pw")) {
			t.Fatalf("hash result: %v", o.err)
		}
		if c, _ := bcrypt.Cost(o.h); c != t09Cost {
			t.Fatalf("cost = %d, want the pool cost %d", c, t09Cost)
		}
		p.Hash(context.Background(), []byte(strings.Repeat("a", 73)), func(h []byte, err error) { res <- out{h, err} })
		if o := t09Recv(t, res, "hash too long"); !errors.Is(o.err, ErrPasswordTooLong) || o.h != nil {
			t.Fatalf("err = %v", o.err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		p.Hash(ctx, []byte("x"), func(h []byte, err error) { res <- out{h, err} })
		if o := t09Recv(t, res, "hash cancelled"); !errors.Is(o.err, context.Canceled) {
			t.Fatalf("err = %v", o.err)
		}
	})
}

func TestAttemptLimiter(t *testing.T) {
	const key = "203.0.113.7|room-a"
	newL := func(opts ...LimiterOption) (*AttemptLimiter, *t09Clock) {
		c := newT09Clock()
		return NewAttemptLimiter(append([]LimiterOption{WithLimiterClock(c)}, opts...)...), c
	}

	t.Run("five failures block for fifteen minutes with retryAfter", func(t *testing.T) {
		l, c := newL()
		for i := range 5 {
			if ra, ok := l.Attempt(key); !ok || ra != 0 {
				t.Fatalf("attempt %d: ok=%v retryAfter=%v", i+1, ok, ra)
			}
			c.Advance(time.Second)
		}
		ra, ok := l.Attempt(key)
		if ok || ra != 15*time.Minute-time.Second {
			t.Fatalf("6th attempt: ok=%v retryAfter=%v", ok, ra)
		}
		if ra, blocked := l.Blocked(key); !blocked || ra != 15*time.Minute-time.Second {
			t.Fatalf("Blocked: %v %v", blocked, ra)
		}
		c.Advance(10 * time.Minute)
		if ra, ok := l.Attempt(key); ok || ra != 5*time.Minute-time.Second {
			t.Fatalf("after 10 min: ok=%v retryAfter=%v", ok, ra)
		}
		c.Advance(5 * time.Minute)
		if _, ok := l.Attempt(key); !ok {
			t.Fatal("still blocked after the block expired")
		}
		// A fresh start: four more attempts are allowed, then the block returns.
		for range 3 {
			if _, ok := l.Attempt(key); !ok {
				t.Fatal("fresh budget not restored")
			}
		}
		if _, ok := l.Attempt(key); !ok {
			t.Fatal("fifth attempt of the new budget refused")
		}
		if _, ok := l.Attempt(key); ok {
			t.Fatal("not blocked again")
		}
	})

	t.Run("a blocked attempt does not extend the block", func(t *testing.T) {
		l, c := newL()
		for range 5 {
			l.Attempt(key)
		}
		c.Advance(14 * time.Minute)
		if _, ok := l.Attempt(key); ok {
			t.Fatal("not blocked")
		}
		c.Advance(time.Minute)
		if _, ok := l.Attempt(key); !ok {
			t.Fatal("hammering a blocked key extended its block")
		}
	})

	t.Run("failures outside the window do not count", func(t *testing.T) {
		l, c := newL()
		for range 4 {
			l.Attempt(key)
			c.Advance(4 * time.Minute) // 4 attempts over 12 minutes
		}
		// t = 16 min: the first attempt (t=0) is out of the 15-minute window.
		if _, ok := l.Attempt(key); !ok {
			t.Fatal("5th attempt refused")
		}
		if _, ok := l.Attempt(key); !ok {
			t.Fatal("blocked although only 4 attempts fall in the window")
		}
	})

	t.Run("slow failures never block", func(t *testing.T) {
		l, c := newL()
		for i := range 50 {
			if _, ok := l.Attempt(key); !ok {
				t.Fatalf("attempt %d blocked", i)
			}
			c.Advance(4 * time.Minute)
		}
	})

	t.Run("keys are independent: ip, room and user", func(t *testing.T) {
		l, _ := newL()
		for range 5 {
			l.Attempt(RoomKeyString("1.1.1.1", "room"))
		}
		if _, ok := l.Attempt(RoomKeyString("1.1.1.1", "room")); ok {
			t.Fatal("not blocked")
		}
		for _, k := range []string{RoomKeyString("2.2.2.2", "room"), RoomKeyString("1.1.1.1", "other"), UserKeyString("1.1.1.1", "room")} {
			if _, ok := l.Attempt(k); !ok {
				t.Fatalf("key %q is blocked by an unrelated key", k)
			}
		}
	})

	t.Run("key shapes", func(t *testing.T) {
		if got := RoomKeyString("1.2.3.4", "Room-A"); got != "R|1.2.3.4|Room-A" {
			t.Fatalf("RoomKey = %q", got)
		}
		if UserKeyString("1.2.3.4", "Alice") != UserKeyString("1.2.3.4", "aLICE") {
			t.Fatal("UserKey is case-sensitive: a login could dodge the limiter by changing case")
		}
		if RoomKeyString("1.2.3.4", "Room") == RoomKeyString("1.2.3.4", "room") {
			t.Fatal("room ids are case-sensitive")
		}
		long := RoomKeyString("1.2.3.4", strings.Repeat("r", 10000))
		if len(long) > maxLimiterKeyBytes || long == RoomKeyString("1.2.3.4", strings.Repeat("r", 10001)) {
			t.Fatalf("long key: len %d", len(long))
		}
	})

	t.Run("Reset forgets the key", func(t *testing.T) {
		l, _ := newL()
		for range 5 {
			l.Attempt(key)
		}
		l.Reset(key)
		l.Reset("never seen")
		for range 5 {
			if _, ok := l.Attempt(key); !ok {
				t.Fatal("Reset did not restore the budget")
			}
		}
	})

	t.Run("Refund gives an attempt back and lifts the block it caused", func(t *testing.T) {
		l, _ := newL()
		for range 4 {
			l.Attempt(key)
		}
		l.Attempt(key) // the 5th: blocks the next one
		if _, blocked := l.Blocked(key); !blocked {
			t.Fatal("not blocked")
		}
		l.Refund(key)
		if _, blocked := l.Blocked(key); blocked {
			t.Fatal("Refund left the block in place")
		}
		if _, ok := l.Attempt(key); !ok {
			t.Fatal("refunded attempt not available")
		}
		l.Refund("never seen")
		l1, _ := newL()
		l1.Attempt(key)
		l1.Refund(key)
		if l1.Len() != 0 {
			t.Fatal("an empty entry was kept")
		}
	})

	t.Run("charge first: concurrent guesses cannot exceed the budget", func(t *testing.T) {
		l := NewAttemptLimiter()
		var allowed atomic.Int32
		var wg sync.WaitGroup
		for range 200 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if _, ok := l.Attempt(key); ok {
					allowed.Add(1)
				}
			}()
		}
		wg.Wait()
		if got := allowed.Load(); got != DefaultMaxAttempts {
			t.Fatalf("%d concurrent attempts allowed, want %d", got, DefaultMaxAttempts)
		}
	})

	t.Run("memory is bounded", func(t *testing.T) {
		l, _ := newL(WithLimiterMaxKeys(100))
		for i := range 5000 {
			l.Attempt(fmt.Sprintf("10.0.%d.%d|room", i/256, i%256))
			if l.Len() > 100 {
				t.Fatalf("Len = %d after %d keys", l.Len(), i+1)
			}
		}
		if l.Len() != 100 {
			t.Fatalf("Len = %d, want 100", l.Len())
		}
	})

	t.Run("the oldest key is evicted first", func(t *testing.T) {
		l, c := newL(WithLimiterMaxKeys(2))
		l.Attempt("a")
		c.Advance(time.Second)
		l.Attempt("b")
		c.Advance(time.Second)
		l.Attempt("c") // evicts "a"
		if _, ok := l.Attempt("a"); !ok {
			t.Fatal("a was not evicted")
		}
	})

	t.Run("expired entries are collected without a goroutine", func(t *testing.T) {
		base := runtime.NumGoroutine()
		l, c := newL()
		for i := range 500 {
			l.Attempt(fmt.Sprintf("k%d", i))
		}
		if l.Len() != 500 {
			t.Fatalf("Len = %d", l.Len())
		}
		c.Advance(15*time.Minute + time.Second)
		if l.Len() != 0 {
			t.Fatalf("expired entries kept: %d", l.Len())
		}
		for range 5 {
			l.Attempt("blocked")
		}
		c.Advance(14 * time.Minute)
		if l.Len() != 1 {
			t.Fatalf("live blocked entry collected early: %d", l.Len())
		}
		c.Advance(2 * time.Minute)
		if l.Len() != 0 {
			t.Fatalf("expired block kept: %d", l.Len())
		}
		if n := runtime.NumGoroutine(); n > base {
			t.Fatalf("limiter started goroutines: %d > %d", n, base)
		}
	})

	t.Run("custom policy", func(t *testing.T) {
		l, c := newL(WithLimiterPolicy(2, time.Minute, 10*time.Second))
		l.Attempt(key)
		l.Attempt(key)
		if ra, ok := l.Attempt(key); ok || ra != 10*time.Second {
			t.Fatalf("ok=%v retryAfter=%v", ok, ra)
		}
		c.Advance(10 * time.Second)
		if _, ok := l.Attempt(key); !ok {
			t.Fatal("block did not expire")
		}
	})

	t.Run("concurrent use is race free", func(t *testing.T) {
		l := NewAttemptLimiter(WithLimiterMaxKeys(50))
		var wg sync.WaitGroup
		for g := range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := range 300 {
					k := fmt.Sprintf("k%d", (g*31+i)%80)
					switch i % 5 {
					case 0:
						l.Reset(k)
					case 1:
						l.Refund(k)
					case 2:
						l.Blocked(k)
					case 3:
						l.Len()
					default:
						l.Attempt(k)
					}
				}
			}()
		}
		wg.Wait()
	})
}

func TestBcryptPoolConstructionRace(t *testing.T) {
	t.Run("context already cancelled", func(t *testing.T) {
		base := runtime.NumGoroutine()
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		p := NewBcryptWorkerPool(ctx, WithPoolCost(t09Cost))
		p.Close()
		if p.Verify(context.Background(), t09Hash(t, "x"), []byte("x"), func(bool) {}) {
			t.Fatal("pool of a cancelled context accepted a job")
		}
		t09Goroutines(t, base)
	})
	t.Run("cancel concurrent with the constructor", func(t *testing.T) {
		base := runtime.NumGoroutine()
		for range 20 {
			ctx, cancel := context.WithCancel(context.Background())
			go cancel()
			p := NewBcryptWorkerPool(ctx, WithPoolCost(t09Cost))
			p.Close()
		}
		t09Goroutines(t, base)
	})
}

func TestBcryptPoolCloseFromDone(t *testing.T) {
	base := runtime.NumGoroutine()
	p := NewBcryptWorkerPool(context.Background(), WithPoolWorkers(1), WithPoolCost(t09Cost))
	returned := make(chan struct{})
	ok := p.Verify(context.Background(), t09Hash(t, "x"), []byte("x"), func(bool) {
		p.Close() // would wait for its own worker
		close(returned)
	})
	if !ok {
		t.Fatal("refused")
	}
	t09Recv(t, returned, "Close from inside done")
	p.Close() // from outside: waits until the worker has left
	t09Goroutines(t, base)
}

func TestBcryptPoolWorkerCostIsPerPool(t *testing.T) {
	for _, cost := range []int{4, 5} {
		p := newT09Pool(t, WithPoolCost(cost))
		res := make(chan []byte, 1)
		p.Hash(context.Background(), []byte("pw"), func(h []byte, _ error) { res <- h })
		if c, _ := bcrypt.Cost(t09Recv(t, res, "hash")); c != cost {
			t.Fatalf("cost = %d, want %d", c, cost)
		}
	}
}

func TestAttemptLimiterBlockedEntriesSurviveFlood(t *testing.T) {
	c := newT09Clock()
	l := NewAttemptLimiter(WithLimiterClock(c), WithLimiterMaxKeys(100))
	ip := netip.MustParseAddr("203.0.113.9")
	admin := UserKey(ip, "admin")
	for range 5 {
		l.Attempt(admin)
	}
	// The same address floods the limiter with more keys than it can hold.
	for i := range 1000 {
		l.Attempt(UserKey(ip, fmt.Sprintf("user%d", i)))
	}
	if _, ok := l.Attempt(admin); ok {
		t.Fatal("a blocked key was evicted by a flood of unblocked ones")
	}
	if l.BlockedEvictions() != 0 || l.Len() > 100 {
		t.Fatalf("evictions=%d len=%d", l.BlockedEvictions(), l.Len())
	}
	// Only when every entry is blocked is a blocked one evicted, and it is counted.
	l2 := NewAttemptLimiter(WithLimiterClock(c), WithLimiterMaxKeys(3))
	for i := range 4 {
		for range 5 {
			l2.Attempt(fmt.Sprintf("k%d", i))
		}
	}
	if l2.Len() != 3 || l2.BlockedEvictions() != 1 {
		t.Fatalf("len=%d evictions=%d", l2.Len(), l2.BlockedEvictions())
	}
	// A block lifted by Refund moves to the unblocked list and can be evicted normally.
	l3 := NewAttemptLimiter(WithLimiterClock(c), WithLimiterMaxKeys(2))
	for range 5 {
		l3.Attempt("a")
	}
	l3.Refund("a")
	l3.Attempt("b")
	l3.Attempt("c")
	if l3.BlockedEvictions() != 0 || l3.Len() != 2 {
		t.Fatalf("len=%d evictions=%d", l3.Len(), l3.BlockedEvictions())
	}
	// An expired block is collected from the blocked list.
	c.Advance(16 * time.Minute)
	if l.Len() != 0 {
		t.Fatalf("len = %d", l.Len())
	}
}

func TestAttemptLimiterIPKey(t *testing.T) {
	tests := []struct{ name, ip, want string }{
		{"ipv4", "203.0.113.7", "203.0.113.7"},
		{"ipv4-mapped", "::ffff:203.0.113.7", "203.0.113.7"},
		{"ipv6 grouped by /64", "2001:db8:1:2:aaaa:bbbb:cccc:dddd", "2001:db8:1:2::/64"},
		{"ipv6 same /64", "2001:db8:1:2::1", "2001:db8:1:2::/64"},
		{"ipv6 zone dropped", "fe80::1%eth0", "fe80::/64"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := LimiterIPKey(netip.MustParseAddr(tc.ip)); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
	if LimiterIPKey(netip.Addr{}) != "invalid" {
		t.Fatal("zero addr")
	}
	a, b := netip.MustParseAddr("2001:db8::1"), netip.MustParseAddr("2001:db8::ffff")
	if RoomKey(a, "r") != RoomKey(b, "r") || UserKey(a, "U") != UserKey(b, "u") {
		t.Fatal("addresses of one /64 must share a key")
	}
	if RoomKey(a, "r") != RoomKeyString("2001:db8::1", "r") || UserKey(a, "u") != UserKeyString("2001:db8::1", "u") {
		t.Fatal("string variants differ")
	}
	if RoomKeyString("not an ip", "r") == RoomKeyString("also not", "r") {
		t.Fatal("unparsable text must stay distinct")
	}
}
