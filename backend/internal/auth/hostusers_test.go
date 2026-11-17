package auth

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// Fixtures: not the default pair, not weak, nothing real.
const (
	t09PwAlice = "alice-0e3f9a1c77d4"
	t09PwBob   = "bob-9b7d02c4e1f6"
)

func t09Users(t *testing.T, cfg config.HostUsers) *HostUsers {
	t.Helper()
	h, err := LoadHostUsers(cfg, WithHashCost(t09Cost))
	if err != nil {
		t.Fatalf("LoadHostUsers: %v", err)
	}
	return h
}

func TestHostUsers(t *testing.T) {
	t.Run("compact form", func(t *testing.T) {
		users, err := ParseHostUsersString("alice:"+t09PwAlice+":Alice A:room1|ops-*, bob:"+t09PwBob, WithHashCost(t09Cost))
		if err != nil {
			t.Fatal(err)
		}
		if len(users) != 2 {
			t.Fatalf("len = %d", len(users))
		}
		if users[0].Username != "alice" || users[0].DisplayName != "Alice A" || !reflect.DeepEqual(users[0].Rooms, []string{"room1", "ops-*"}) {
			t.Fatalf("alice: %+v", users[0])
		}
		if users[1].Username != "bob" || users[1].DisplayName != "" || !reflect.DeepEqual(users[1].Rooms, []string{"*"}) {
			t.Fatalf("bob: %+v", users[1])
		}
	})

	t.Run("JSON form", func(t *testing.T) {
		src := `[{"username":"alice","password":"` + t09PwAlice + `","displayName":"Alice","allowedRooms":["a","b-*"]},` +
			`{"username":"bob","password":"` + t09PwBob + `","allowed_rooms":[]}]`
		users, err := ParseHostUsersString(src, WithHashCost(t09Cost))
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(users[0].Rooms, []string{"a", "b-*"}) || users[0].DisplayName != "Alice" {
			t.Fatalf("alice: %+v", users[0])
		}
		if !reflect.DeepEqual(users[1].Rooms, []string{"*"}) {
			t.Fatalf("empty allowed_rooms must default to *: %+v", users[1])
		}
	})

	t.Run("empty input is no users", func(t *testing.T) {
		users, err := ParseHostUsersString("  ", WithHashCost(t09Cost))
		if err != nil || len(users) != 0 {
			t.Fatalf("%v %v", users, err)
		}
		h := t09Users(t, nil)
		if h.Len() != 0 {
			t.Fatal("Len")
		}
		if _, ok := h.Verify("alice", t09PwAlice); ok {
			t.Fatal("login with no users configured")
		}
	})

	t.Run("syntax errors from config are wrapped without the input", func(t *testing.T) {
		_, err := ParseHostUsersString("alice-without-password", WithHashCost(t09Cost))
		if err == nil || strings.Contains(err.Error(), "alice-without-password") {
			t.Fatalf("err = %v", err)
		}
	})

	t.Run("plaintext is hashed at load, a bcrypt hash is kept", func(t *testing.T) {
		pre, err := HashPassword([]byte("from-an-operator-tool-1"), 10)
		if err != nil {
			t.Fatal(err)
		}
		users, err := ParseHostUsers(config.HostUsers{
			{Username: "alice", Password: config.Secret(t09PwAlice)},
			{Username: "carol", Password: config.Secret(pre)},
		}, WithHashCost(t09Cost))
		if err != nil {
			t.Fatal(err)
		}
		if string(users[0].hash) == t09PwAlice || !strings.HasPrefix(string(users[0].hash), "$2") {
			t.Fatal("plaintext password kept as is")
		}
		if c, _ := bcrypt.Cost(users[0].hash); c != t09Cost {
			t.Fatalf("hashed at cost %d", c)
		}
		if string(users[1].hash) != string(pre) {
			t.Fatal("an operator hash must be kept untouched")
		}
		h, err := NewHostUsers(users, WithHashCost(t09Cost))
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := h.Verify("alice", t09PwAlice); !ok {
			t.Fatal("alice cannot log in")
		}
		if _, ok := h.Verify("carol", "from-an-operator-tool-1"); !ok {
			t.Fatal("carol (hash in config) cannot log in")
		}
		if _, ok := h.Verify("carol", string(pre)); ok {
			t.Fatal("the hash itself must not be a password")
		}
	})

	t.Run("verify", func(t *testing.T) {
		h := t09Users(t, config.HostUsers{
			{Username: "Alice", Password: config.Secret(t09PwAlice), DisplayName: "Alice A", AllowedRooms: []string{"ops-*", "demo"}},
			{Username: "bob", Password: config.Secret(t09PwBob)},
		})
		tests := []struct {
			name, user, pw string
			ok             bool
		}{
			{"right", "Alice", t09PwAlice, true},
			{"username is case-insensitive", "aLiCe", t09PwAlice, true},
			{"wrong password", "Alice", t09PwBob, false},
			{"other user's password", "bob", t09PwAlice, false},
			{"unknown user", "mallory", t09PwAlice, false},
			{"empty user", "", t09PwAlice, false},
			{"empty password", "Alice", "", false},
			{"prefix of the user", "Alic", t09PwAlice, false},
			{"user with a NUL suffix", "Alice\x00", t09PwAlice, false},
			{"password with a suffix", "Alice", t09PwAlice + "x", false},
		}
		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				p, ok := h.Verify(tc.user, tc.pw)
				if ok != tc.ok {
					t.Fatalf("ok = %v, want %v", ok, tc.ok)
				}
				if !ok && !reflect.DeepEqual(p, Principal{}) {
					t.Fatalf("a failed login returned a principal: %+v", p)
				}
			})
		}

		p, _ := h.Verify("alice", t09PwAlice)
		want := Principal{Subject: "host:Alice", Name: "Alice A", Rooms: []string{"ops-*", "demo"}, Source: SourceHostUser, LockName: true}
		if !reflect.DeepEqual(p, want) {
			t.Fatalf("principal = %+v, want %+v", p, want)
		}
		if p.IsAnonymous() {
			t.Fatal("host principal is anonymous")
		}
		b, _ := h.Verify("bob", t09PwBob)
		if b.Name != "bob" || !reflect.DeepEqual(b.Rooms, []string{"*"}) {
			t.Fatalf("bob = %+v (name defaults to the username, rooms to *)", b)
		}
	})

	t.Run("allowed rooms drive AllowsRoom", func(t *testing.T) {
		h := t09Users(t, config.HostUsers{
			{Username: "alice", Password: config.Secret(t09PwAlice), AllowedRooms: []string{"ops-*", "demo"}},
			{Username: "bob", Password: config.Secret(t09PwBob)},
		})
		alice, _ := h.Verify("alice", t09PwAlice)
		bob, _ := h.Verify("bob", t09PwBob)
		for room, want := range map[string]bool{"ops-1": true, "demo": true, "demo2": false, "OPS-1": false, "other": false} {
			if got := alice.AllowsRoom(room); got != want {
				t.Errorf("alice.AllowsRoom(%q) = %v, want %v", room, got, want)
			}
		}
		for _, room := range []string{"ops-1", "anything", "x"} {
			if !bob.AllowsRoom(room) {
				t.Errorf("bob (default *) must enter %q", room)
			}
		}
	})

	t.Run("principals share no memory with the verifier", func(t *testing.T) {
		h := t09Users(t, config.HostUsers{{Username: "alice", Password: config.Secret(t09PwAlice), AllowedRooms: []string{"a"}}})
		p, _ := h.Verify("alice", t09PwAlice)
		p.Rooms[0] = "*"
		q, _ := h.Verify("alice", t09PwAlice)
		if q.Rooms[0] != "a" {
			t.Fatal("a caller mutated the account's allow-list")
		}
	})

	t.Run("hashes and passwords stay out of formatted output", func(t *testing.T) {
		users, err := ParseHostUsers(config.HostUsers{{Username: "alice", Password: config.Secret(t09PwAlice)}}, WithHashCost(t09Cost))
		if err != nil {
			t.Fatal(err)
		}
		hash := string(users[0].hash)
		h, _ := NewHostUsers(users, WithHashCost(t09Cost))
		for _, s := range []string{
			fmt.Sprintf("%v|%+v|%#v|%s", users[0], users[0], users[0], users[0]),
			fmt.Sprintf("%v|%+v|%#v", users, users, users[0].hash),
			fmt.Sprintf("%+v", h),
			slog.GroupValue(slog.Any("u", users[0]), slog.Any("h", users[0].hash)).String(),
		} {
			if strings.Contains(s, hash) || strings.Contains(s, t09PwAlice) {
				t.Fatalf("secret material in %q", s)
			}
		}
	})

	t.Run("concurrent verify is race free", func(t *testing.T) {
		h := t09Users(t, config.HostUsers{
			{Username: "alice", Password: config.Secret(t09PwAlice)},
			{Username: "bob", Password: config.Secret(t09PwBob)},
		})
		var wg sync.WaitGroup
		for g := range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := range 5 {
					user, pw := "alice", t09PwAlice
					if (g+i)%2 == 0 {
						user, pw = "nobody", "x"
					}
					if _, ok := h.Verify(user, pw); ok != (user == "alice") {
						t.Errorf("Verify(%s) = %v", user, ok)
					}
				}
			}()
		}
		wg.Wait()
	})
}

func TestHostUsersRefusals(t *testing.T) {
	long := strings.Repeat("a", MaxPasswordBytes+1)
	badHash := "$2a$12$" + strings.Repeat("!", 53)
	hugeCost := "$2a$31$" + strings.Repeat(".", 53)
	tests := []struct {
		name    string
		cfg     config.HostUsers
		wantErr string
		is      error
	}{
		{"empty username", config.HostUsers{{Username: " ", Password: "pw-0e3f9a1c77d4"}}, "empty username", nil},
		{"empty password", config.HostUsers{{Username: "alice"}}, "empty password", nil},
		{"duplicate, case-insensitive", config.HostUsers{
			{Username: "alice", Password: "pw-0e3f9a1c77d4"}, {Username: "ALICE", Password: "pw-9b7d02c4e1f6"}}, "duplicate username", nil},
		{"default credentials", config.HostUsers{{Username: "username", Password: "password"}}, "default credentials", nil},
		{"empty allowed_rooms entry", config.HostUsers{{Username: "alice", Password: "pw-0e3f9a1c77d4", AllowedRooms: []string{"a", ""}}}, "empty allowed_rooms entry", nil},
		{"password over 72 bytes", config.HostUsers{{Username: "alice", Password: config.Secret(long)}}, "", ErrPasswordTooLong},
		{"malformed bcrypt hash", config.HostUsers{{Username: "alice", Password: config.Secret(badHash)}}, "malformed bcrypt hash", nil},
		{"truncated bcrypt hash", config.HostUsers{{Username: "alice", Password: config.Secret(("$2a$12$" + strings.Repeat("a", 53))[:59])}}, "malformed bcrypt hash", nil},
		{"bcrypt cost too low", config.HostUsers{{Username: "alice", Password: config.Secret("$2a$04$" + strings.Repeat("a", 53))}}, "cost", nil},
		{"bcrypt cost out of bounds", config.HostUsers{{Username: "alice", Password: config.Secret(hugeCost)}}, "cost", nil},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ParseHostUsers(tc.cfg, WithHashCost(t09Cost))
			if err == nil {
				t.Fatal("expected an error")
			}
			if tc.wantErr != "" && !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("err = %v, want it to mention %q", err, tc.wantErr)
			}
			if tc.is != nil && !errors.Is(err, tc.is) {
				t.Fatalf("err = %v, want %v", err, tc.is)
			}
			for _, u := range tc.cfg {
				if pw := u.Password.Reveal(); pw != "" && strings.Contains(err.Error(), pw) {
					t.Fatalf("the error contains a password: %v", err)
				}
			}
			if _, lerr := LoadHostUsers(tc.cfg, WithHashCost(t09Cost)); lerr == nil {
				t.Fatal("LoadHostUsers accepted it")
			}
		})
	}

	t.Run("a hand-built user has no hash", func(t *testing.T) {
		if _, err := NewHostUsers([]HostUser{{Username: "alice"}}, WithHashCost(t09Cost)); err == nil {
			t.Fatal("a user without hash was accepted")
		}
	})
}

func TestHostUsersTimingEqualised(t *testing.T) {
	h := t09Users(t, config.HostUsers{
		{Username: "alice", Password: config.Secret(t09PwAlice)},
		{Username: "bob", Password: config.Secret(t09PwBob)},
	})
	var calls []passwordHash
	h.verify = func(hash passwordHash, pw []byte) bool {
		calls = append(calls, hash)
		return VerifyPassword(hash, pw)
	}
	dummy := h.dummies[t09Cost]
	for _, tc := range []struct {
		user, pw string
		known    bool
	}{
		{"alice", t09PwAlice, true},
		{"alice", "wrong", true},
		{"nobody", t09PwAlice, false},
		{"", "", false},
	} {
		calls = calls[:0]
		_, _ = h.Verify(tc.user, tc.pw)
		if len(calls) != 1 {
			t.Fatalf("Verify(%q) ran %d bcrypt comparisons, want exactly 1", tc.user, len(calls))
		}
		isDummy := string(calls[0]) == string(dummy)
		if isDummy == tc.known {
			t.Fatalf("Verify(%q): dummy hash used = %v", tc.user, isDummy)
		}
	}
	if VerifyPassword(dummy, []byte(t09PwAlice)) {
		t.Fatal("dummy hash matched")
	}
}

// t09Mixed builds a verifier whose accounts have bcrypt costs 4 and 6.
func t09Mixed(t *testing.T) *HostUsers {
	t.Helper()
	low, err := HashPassword([]byte(t09PwAlice), 4)
	if err != nil {
		t.Fatal(err)
	}
	high, err := HashPassword([]byte(t09PwBob), 6)
	if err != nil {
		t.Fatal(err)
	}
	h, err := NewHostUsers([]HostUser{
		{Username: "low", Rooms: []string{"*"}, hash: low},
		{Username: "high", Rooms: []string{"*"}, hash: high},
	})
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func t09CostOf(t *testing.T, hash []byte) int {
	t.Helper()
	c, err := bcrypt.Cost(hash)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// A known and an unknown user must run the same set of comparisons, one per
// distinct cost, or the response time tells which usernames exist.
func TestHostUsersMixedCostsTimingEqualised(t *testing.T) {
	h := t09Mixed(t)
	var costs []int
	h.verify = func(hash passwordHash, pw []byte) bool {
		costs = append(costs, t09CostOf(t, hash))
		return VerifyPassword(hash, pw)
	}
	for _, tc := range []struct {
		user, pw string
		ok       bool
	}{
		{"low", t09PwAlice, true},
		{"high", t09PwBob, true},
		{"low", "wrong", false},
		{"high", "wrong", false},
		{"nobody", t09PwAlice, false},
	} {
		costs = costs[:0]
		if _, ok := h.Verify(tc.user, tc.pw); ok != tc.ok {
			t.Fatalf("Verify(%q) = %v", tc.user, ok)
		}
		if !reflect.DeepEqual(costs, []int{4, 6}) {
			t.Fatalf("Verify(%q) compared at costs %v, want [4 6] for every username", tc.user, costs)
		}
	}
}

// t09FakePool records the hashes it is asked to compare and runs them inline on
// a goroutine of its own, like a pool worker.
type t09FakePool struct {
	mu      sync.Mutex
	costs   []int
	refuseN int // refuse the Nth submission (1-based); 0 = never
	n       int
	t       *testing.T
}

func (p *t09FakePool) Verify(ctx context.Context, hash, pw []byte, done func(bool)) bool {
	p.mu.Lock()
	p.n++
	refuse := p.refuseN != 0 && p.n == p.refuseN
	if !refuse {
		p.costs = append(p.costs, t09CostOf(p.t, hash))
	}
	p.mu.Unlock()
	if refuse {
		return false
	}
	h, w := bytes.Clone(hash), bytes.Clone(pw)
	go func() {
		if ctx.Err() != nil {
			done(false)
			return
		}
		done(VerifyPassword(h, w))
	}()
	return true
}

func TestHostUsersVerifyAsync(t *testing.T) {
	h := t09Mixed(t)
	type res struct {
		p  Principal
		ok bool
	}
	run := func(t *testing.T, pool BcryptPool, ctx context.Context, user, pw string) (res, bool) {
		t.Helper()
		ch := make(chan res, 2)
		accepted := h.VerifyAsync(ctx, pool, user, pw, func(p Principal, ok bool) { ch <- res{p, ok} })
		if !accepted {
			return res{}, false
		}
		r := t09Recv(t, ch, "done")
		select {
		case <-ch:
			t.Fatal("done called twice")
		case <-time.After(30 * time.Millisecond):
		}
		return r, true
	}

	t.Run("results and equalised work through the pool", func(t *testing.T) {
		for _, tc := range []struct {
			user, pw string
			ok       bool
		}{{"low", t09PwAlice, true}, {"HIGH", t09PwBob, true}, {"low", "x", false}, {"high", t09PwAlice, false}, {"nobody", "x", false}} {
			fp := &t09FakePool{t: t}
			r, accepted := run(t, fp, context.Background(), tc.user, tc.pw)
			if !accepted || r.ok != tc.ok {
				t.Fatalf("%s: accepted=%v ok=%v", tc.user, accepted, r.ok)
			}
			if tc.ok && (r.p.Source != SourceHostUser || !r.p.LockName) {
				t.Fatalf("principal %+v", r.p)
			}
			if !tc.ok && !reflect.DeepEqual(r.p, Principal{}) {
				t.Fatalf("principal on failure: %+v", r.p)
			}
			slices.Sort(fp.costs)
			if !reflect.DeepEqual(fp.costs, []int{4, 6}) {
				t.Fatalf("%s: pool saw costs %v, want [4 6] for every username", tc.user, fp.costs)
			}
		}
	})

	t.Run("real pool", func(t *testing.T) {
		pool := newT09Pool(t)
		r, accepted := run(t, pool, context.Background(), "low", t09PwAlice)
		if !accepted || !r.ok || r.p.Subject != "host:low" {
			t.Fatalf("%+v %v", r, accepted)
		}
	})

	t.Run("saturated pool: false and done never called", func(t *testing.T) {
		pool := newT09Pool(t, WithPoolWorkers(1), WithPoolQueue(1))
		started, release := make(chan struct{}, 1), make(chan struct{})
		t09Block(t, pool, started, release)
		t09Recv(t, started, "blocker")
		var calls atomic.Int32
		// Two comparisons are needed and only one slot is free.
		if h.VerifyAsync(context.Background(), pool, "low", t09PwAlice, func(Principal, bool) { calls.Add(1) }) {
			t.Fatal("accepted by a saturated pool")
		}
		close(release)
		time.Sleep(200 * time.Millisecond)
		if calls.Load() != 0 {
			t.Fatal("done called although VerifyAsync returned false")
		}
	})

	t.Run("refusal part-way", func(t *testing.T) {
		fp := &t09FakePool{t: t, refuseN: 2}
		var calls atomic.Int32
		if h.VerifyAsync(context.Background(), fp, "low", t09PwAlice, func(Principal, bool) { calls.Add(1) }) {
			t.Fatal("accepted")
		}
		time.Sleep(200 * time.Millisecond)
		if calls.Load() != 0 {
			t.Fatal("done called after a refusal")
		}
	})

	t.Run("cancelled context", func(t *testing.T) {
		pool := newT09Pool(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		r, accepted := run(t, pool, ctx, "low", t09PwAlice)
		if !accepted || r.ok {
			t.Fatalf("a cancelled login succeeded: %+v", r)
		}
	})

	t.Run("closed pool and nil arguments", func(t *testing.T) {
		pool := NewBcryptWorkerPool(context.Background(), WithPoolCost(t09Cost))
		pool.Close()
		if h.VerifyAsync(context.Background(), pool, "low", t09PwAlice, func(Principal, bool) {}) {
			t.Fatal("closed pool accepted")
		}
		if h.VerifyAsync(context.Background(), nil, "low", "x", func(Principal, bool) {}) || h.VerifyAsync(context.Background(), pool, "low", "x", nil) {
			t.Fatal("nil argument accepted")
		}
	})
}

func t09Secret(t *testing.T) config.Secret {
	t.Helper()
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return config.Secret(hex.EncodeToString(b))
}

// config applies the same shape to the password_hash of a room rule; the two
// must accept the same hashes (within auth's own cost ceiling).
func TestHostUsersBcryptHashShapeMatchesConfig(t *testing.T) {
	good := "$2a$12$" + strings.Repeat("a", 53)
	tests := []struct{ name, hash string }{
		{"valid 2a", good},
		{"valid 2b", "$2b$10$" + strings.Repeat("./A", 17) + "zz"},
		{"valid 2y cost 16", "$2y$16$" + strings.Repeat("Z", 53)},
		{"bang characters", "$2a$12$" + strings.Repeat("!", 53)},
		{"cost 4", "$2a$04$" + strings.Repeat("a", 53)},
		{"cost 9", "$2a$09$" + strings.Repeat("a", 53)},
		{"truncated at 59", good[:59]},
		{"one char too long", good + "a"},
		{"bad version", "$2x$12$" + strings.Repeat("a", 53)},
		{"one digit cost", "$2a$7$" + strings.Repeat("a", 54)},
		{"plaintext", "correct-horse-battery"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cfg := config.Default()
			cfg.Auth.Secret = t09Secret(t)
			cfg.Access.Rules = []config.AccessRule{{Match: "r-*", Mode: []string{"password"}, PasswordHash: config.Secret(tc.hash)}}
			cfgOK := config.Validate(cfg) == nil
			authOK := checkHashCost([]byte(tc.hash)) == nil
			// auth also caps the cost at 16, config only at 31: the cases above stay within 16.
			if cfgOK != authOK {
				t.Fatalf("config accepts=%v, auth accepts=%v", cfgOK, authOK)
			}
		})
	}
	t.Run("config baseline is valid", func(t *testing.T) {
		cfg := config.Default()
		cfg.Auth.Secret = t09Secret(t)
		if err := config.Validate(cfg); err != nil {
			t.Fatalf("baseline: %v", err)
		}
	})
	t.Run("auth cost ceiling", func(t *testing.T) {
		if checkHashCost([]byte("$2a$17$"+strings.Repeat("a", 53))) == nil {
			t.Fatal("cost 17 accepted")
		}
	})
}

func TestHostUsersLongPasswordNeverMatches(t *testing.T) {
	pw72 := strings.Repeat("k", MaxPasswordBytes)
	h := t09Users(t, config.HostUsers{{Username: "alice", Password: config.Secret(pw72)}})
	if _, ok := h.Verify("alice", pw72); !ok {
		t.Fatal("the 72-byte password must work")
	}
	for _, extra := range []string{"x", strings.Repeat("y", 56)} {
		if _, ok := h.Verify("alice", pw72+extra); ok {
			t.Fatalf("a candidate longer than 72 bytes (+%d) matched through bcrypt truncation", len(extra))
		}
	}
}
