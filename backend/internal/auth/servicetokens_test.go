package auth

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

const (
	t12Root   = "t12-root-secret-0123456789abcdef-0123456789"
	t12Room   = "standup"
	t12Brk    = "standup~b1-0123456789ab"
	t12Secret = "uuid-secret-1234"
)

type t12Clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *t12Clock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *t12Clock) Advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

func t12New(t testing.TB) (*ServiceTokens, *t12Clock, *Keyring) {
	t.Helper()
	kr := t10Keyring(t, t12Root)
	clk := &t12Clock{t: time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)}
	s, err := NewServiceTokens(kr, WithServiceTokenClock(clk.Now))
	if err != nil {
		t.Fatal(err)
	}
	return s, clk, kr
}

func t12Brkt() BreakoutClaims {
	return BreakoutClaims{Room: t12Brk, Main: t12Room, SessionID: "sid-1", UUID: t12Secret, Identity: "oidc:iss|u1", Presenter: true}
}

func t12API() APIClaims {
	return APIClaims{PeerID: "peer-1", SessionID: "sid-1", Room: t12Room, Role: protocol.RoleGuest}
}

// t12Tokens mints one token per purpose and the matching verifiers.
type t12Kind struct {
	name    string
	purpose Purpose
	token   string
	verify  func(string) error
}

func t12Kinds(t testing.TB, s *ServiceTokens) []t12Kind {
	t.Helper()
	must := func(tok string, _ any, err error) string {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return tok
	}
	cr, _, e1 := s.IssueCreateRoom(t12Room)
	id, _, e2 := s.IssueIdentity(Principal{Subject: "oidc:i|s", Name: "Ada", Source: SourceOIDC})
	pr, _, e3 := s.IssuePresenter(t12Room, Principal{Subject: "oidc:i|s", Name: "Ada"})
	bk, bc, e4 := s.IssueBreakoutTicket(t12Brkt())
	ap, ac, e5 := s.IssueAPIToken(t12API())
	mm, _, e6 := s.IssueMattermostRoomToken(t12Room)
	return []t12Kind{
		{"createRoom", PurposeSvcCreateRoom, must(cr, nil, e1), func(x string) error { _, err := s.VerifyCreateRoom(x); return err }},
		{"identity", PurposeSvcIdentity, must(id, nil, e2), func(x string) error { _, err := s.VerifyIdentity(x); return err }},
		{"presenter", PurposeSvcPresenter, must(pr, nil, e3), func(x string) error { _, _, err := s.VerifyPresenter(x); return err }},
		{"breakout", PurposeBreakout, must(bk, bc, e4), func(x string) error { _, err := s.VerifyBreakoutTicket(x, 0); return err }},
		{"api", PurposeAPI, must(ap, ac, e5), func(x string) error { _, err := s.VerifyAPIToken(x); return err }},
		{"mattermost", PurposeMattermost, must(mm, nil, e6), func(x string) error { _, err := s.VerifyMattermostRoomToken(x); return err }},
	}
}

func TestServiceTokens(t *testing.T) {
	s, clk, kr := t12New(t)
	kinds := t12Kinds(t, s)

	t.Run("round trip", func(t *testing.T) {
		for _, k := range kinds {
			if err := k.verify(k.token); err != nil {
				t.Errorf("%s: %v", k.name, err)
			}
		}
		tok, exp, _ := s.IssueCreateRoom(t12Room)
		if want := clk.Now().Add(ServiceTokenTTL); !exp.Equal(want) {
			t.Errorf("exp = %v, want %v", exp, want)
		}
		if room, err := s.VerifyCreateRoom(tok); err != nil || room != t12Room {
			t.Errorf("room = %q, %v", room, err)
		}
	})

	t.Run("cross use of every pair", func(t *testing.T) {
		for _, a := range kinds {
			for _, b := range kinds {
				if a.name == b.name {
					continue
				}
				if err := b.verify(a.token); err == nil {
					t.Errorf("%s token verified as %s", a.name, b.name)
				}
			}
		}
	})

	t.Run("peer jwt cross use", func(t *testing.T) {
		clkJ := &t10Clock{t: clk.Now()}
		p := t10New(t, clkJ, t10Cfg())
		peer, _, err := p.Issue(PeerTokenSpec{Subject: "u", AllowedRooms: []string{"*"}})
		if err != nil {
			t.Fatal(err)
		}
		for _, k := range kinds {
			if k.verify(peer) == nil {
				t.Errorf("peer JWT verified as %s", k.name)
			}
			if _, _, err := p.Verify(k.token); err == nil {
				t.Errorf("%s token verified as peer JWT", k.name)
			}
		}
	})

	t.Run("right key wrong typ is ErrJWTType", func(t *testing.T) {
		for _, k := range kinds {
			for _, other := range Purposes() {
				if other == k.purpose || other == PurposeICETest {
					continue
				}
				c := &roomClaims{Room: t12Room}
				c.RegisteredClaims = jwt.RegisteredClaims{
					Issuer: JWTSelfIssuer, Audience: jwt.ClaimStrings{k.purpose.TokenType()},
					ExpiresAt: jwt.NewNumericDate(clk.Now().Add(time.Minute)), IssuedAt: jwt.NewNumericDate(clk.Now()),
				}
				c.Type = other.TokenType()
				tok, err := jwt.NewWithClaims(jwt.SigningMethodHS256, c).SignedString(kr.Key(k.purpose))
				if err != nil {
					t.Fatal(err)
				}
				if err := k.verify(tok); !errors.Is(err, ErrJWTType) {
					t.Errorf("%s with typ %s: %v, want ErrJWTType", k.name, other, err)
				}
			}
		}
	})

	t.Run("wrong audience, issuer, missing exp, alg none", func(t *testing.T) {
		mk := func(mod func(*roomClaims)) string {
			c := &roomClaims{Room: t12Room}
			c.RegisteredClaims = jwt.RegisteredClaims{
				Issuer: JWTSelfIssuer, Audience: jwt.ClaimStrings{PurposeSvcCreateRoom.TokenType()},
				ExpiresAt: jwt.NewNumericDate(clk.Now().Add(time.Minute)), IssuedAt: jwt.NewNumericDate(clk.Now()),
			}
			c.Type = PurposeSvcCreateRoom.TokenType()
			mod(c)
			tok, err := jwt.NewWithClaims(jwt.SigningMethodHS256, c).SignedString(kr.Key(PurposeSvcCreateRoom))
			if err != nil {
				t.Fatal(err)
			}
			return tok
		}
		cases := []struct {
			name string
			tok  string
			want error
		}{
			{"audience", mk(func(c *roomClaims) { c.Audience = jwt.ClaimStrings{"x"} }), ErrJWTAudience},
			{"issuer", mk(func(c *roomClaims) { c.Issuer = "evil" }), ErrJWTIssuer},
			{"no exp", mk(func(c *roomClaims) { c.ExpiresAt = nil }), ErrJWTClaims},
			{"bad room", mk(func(c *roomClaims) { c.Room = "api" }), ErrJWTClaims},
		}
		for _, c := range cases {
			if _, err := s.VerifyCreateRoom(c.tok); !errors.Is(err, c.want) {
				t.Errorf("%s: %v, want %v", c.name, err, c.want)
			}
		}
		none, _ := jwt.NewWithClaims(jwt.SigningMethodNone, &roomClaims{Room: t12Room}).SignedString(jwt.UnsafeAllowNoneSignatureType)
		if _, err := s.VerifyCreateRoom(none); !errors.Is(err, ErrJWTAlgorithm) {
			t.Errorf("alg none: %v", err)
		}
	})

	t.Run("two minutes then expired", func(t *testing.T) {
		clk.Advance(ServiceTokenTTL + JWTLeeway + time.Second)
		for _, k := range kinds {
			if k.purpose == PurposeBreakout || k.purpose == PurposeAPI || k.purpose == PurposeMattermost {
				continue
			}
			if err := k.verify(k.token); !errors.Is(err, ErrJWTExpired) {
				t.Errorf("%s: %v, want expired", k.name, err)
			}
		}
		if JWTErrorCode(ErrJWTExpired) != protocol.CodeAuthTokenExpired {
			t.Error("expired maps to the wrong code")
		}
	})

	t.Run("different root never verifies", func(t *testing.T) {
		other, err := NewServiceTokens(t10Keyring(t, "t12-other-root-secret-0123456789abcdef-01"), WithServiceTokenClock(clk.Now))
		if err != nil {
			t.Fatal(err)
		}
		tok, _, _ := other.IssueCreateRoom(t12Room)
		if _, err := s.VerifyCreateRoom(tok); !errors.Is(err, ErrJWTSignature) {
			t.Errorf("got %v", err)
		}
	})
}

func TestServiceTokensIdentityAndPresenter(t *testing.T) {
	s, _, _ := t12New(t)
	tok, _, err := s.IssueIdentity(Principal{
		Subject: "oidc:i|s", Name: "Ada", Email: "a@x.org", Source: SourceOIDC, LockName: true,
		Presenter: true, Rooms: []string{"*"}, CreateRooms: []string{"r"},
	})
	if err != nil {
		t.Fatal(err)
	}
	p, err := s.VerifyIdentity(tok)
	if err != nil {
		t.Fatal(err)
	}
	if p.Subject != "oidc:i|s" || p.Name != "Ada" || p.Email != "a@x.org" || !p.LockName || p.Source != SourceOIDC {
		t.Errorf("principal = %+v", p)
	}
	if p.Presenter || len(p.Rooms) != 0 || len(p.CreateRooms) != 0 {
		t.Errorf("identity token widened access: %+v", p)
	}
	pt, _, err := s.IssuePresenter(t12Brk, Principal{Subject: "jwt:u", Name: "Bo"})
	if err != nil {
		t.Fatal(err)
	}
	room, pp, err := s.VerifyPresenter(pt)
	if err != nil || room != t12Brk || !pp.Presenter || pp.Subject != "jwt:u" || len(pp.Rooms) != 0 {
		t.Errorf("presenter = %q %+v %v", room, pp, err)
	}
	bad := []Principal{{}, {Subject: "x\x00y"}, {Subject: "u", Source: "weird"}}
	for _, b := range bad {
		if _, _, err := s.IssueIdentity(b); !errors.Is(err, ErrServiceTokenSpec) {
			t.Errorf("IssueIdentity(%+v) = %v", b, err)
		}
	}
	for _, r := range []string{"", "api", "a b", strings.Repeat("a", 200)} {
		if _, _, err := s.IssueCreateRoom(r); !errors.Is(err, ErrServiceTokenSpec) {
			t.Errorf("IssueCreateRoom(%q) = %v", r, err)
		}
		if _, _, err := s.IssuePresenter(r, Principal{Subject: "u"}); !errors.Is(err, ErrServiceTokenSpec) {
			t.Errorf("IssuePresenter(%q) = %v", r, err)
		}
	}
	if _, _, err := s.IssueCreateRoom(t12Brk); !errors.Is(err, ErrServiceTokenSpec) {
		t.Error("createRoom for a breakout id must be refused")
	}
	if _, _, err := s.IssueMattermostRoomToken("api"); !errors.Is(err, ErrServiceTokenSpec) {
		t.Error("mattermost reserved room must be refused")
	}
}

func TestBreakoutTicket(t *testing.T) {
	s, clk, _ := t12New(t)
	tok, issued, err := s.IssueBreakoutTicket(t12Brkt())
	if err != nil {
		t.Fatal(err)
	}
	if issued.JTI == "" || !issued.ExpiresAt.Equal(clk.Now().Add(BreakoutTicketTTL)) {
		t.Fatalf("issued = %v", issued)
	}
	got, err := s.VerifyBreakoutTicket(tok, 0)
	if err != nil {
		t.Fatal(err)
	}
	want := t12Brkt()
	want.JTI, want.ExpiresAt = issued.JTI, issued.ExpiresAt
	if !got.ExpiresAt.Equal(want.ExpiresAt) {
		t.Errorf("exp %v want %v", got.ExpiresAt, want.ExpiresAt)
	}
	got.ExpiresAt = want.ExpiresAt
	if got != want {
		t.Errorf("got %+v want %+v", got, want)
	}

	t.Run("jti unique and caller supplied", func(t *testing.T) {
		_, a, _ := s.IssueBreakoutTicket(t12Brkt())
		if a.JTI == issued.JTI {
			t.Error("jti repeated")
		}
		c := t12Brkt()
		c.JTI = "fixed-jti"
		_, b, err := s.IssueBreakoutTicket(c)
		if err != nil || b.JTI != "fixed-jti" {
			t.Errorf("%v %v", b, err)
		}
	})

	t.Run("uuid binding", func(t *testing.T) {
		if !got.BoundTo(t12Secret) || got.BoundTo("other") || got.BoundTo("") {
			t.Error("BoundTo wrong")
		}
	})

	t.Run("presenter false and no identity survive", func(t *testing.T) {
		c := t12Brkt()
		c.Presenter, c.Identity = false, ""
		tk, _, _ := s.IssueBreakoutTicket(c)
		g, err := s.VerifyBreakoutTicket(tk, 0)
		if err != nil || g.Presenter || g.Identity != "" {
			t.Errorf("%+v %v", g, err)
		}
	})

	t.Run("main room ticket", func(t *testing.T) {
		c := t12Brkt()
		c.Room = t12Room
		if _, _, err := s.IssueBreakoutTicket(c); err != nil {
			t.Error(err)
		}
	})

	t.Run("invalid claims refused", func(t *testing.T) {
		for name, mod := range map[string]func(*BreakoutClaims){
			"room": func(c *BreakoutClaims) { c.Room = "x y" }, "main": func(c *BreakoutClaims) { c.Main = "api" },
			"sid": func(c *BreakoutClaims) { c.SessionID = "" }, "uuid": func(c *BreakoutClaims) { c.UUID = "" },
		} {
			c := t12Brkt()
			mod(&c)
			if _, _, err := s.IssueBreakoutTicket(c); !errors.Is(err, ErrServiceTokenSpec) {
				t.Errorf("%s: %v", name, err)
			}
		}
	})

	t.Run("redaction", func(t *testing.T) {
		for _, out := range []string{fmt.Sprint(got), fmt.Sprintf("%#v", got), fmt.Sprintf("%v", got.LogValue())} {
			if strings.Contains(out, t12Secret) || strings.Contains(out, "oidc:iss") {
				t.Errorf("leak in %q", out)
			}
		}
	})

	t.Run("expiry and return window", func(t *testing.T) {
		clk.Advance(BreakoutTicketTTL - time.Minute)
		if _, err := s.VerifyBreakoutTicket(tok, 0); err != nil {
			t.Fatalf("11h59: %v", err)
		}
		clk.Advance(time.Minute + JWTLeeway + time.Second)
		if _, err := s.VerifyBreakoutTicket(tok, 0); !errors.Is(err, ErrJWTExpired) {
			t.Fatalf("expired: %v", err)
		}
		g, err := s.VerifyBreakoutTicket(tok, 10*time.Minute)
		if err != nil || !g.Expired || g.JTI != issued.JTI || !g.ExpiresAt.Equal(issued.ExpiresAt) {
			t.Fatalf("window: %+v %v", g, err)
		}
		clk.Advance(11 * time.Minute)
		if _, err := s.VerifyBreakoutTicket(tok, 10*time.Minute); !errors.Is(err, ErrJWTExpired) {
			t.Fatalf("after window: %v", err)
		}
		if _, err := s.VerifyBreakoutTicket(tok, -time.Hour); !errors.Is(err, ErrJWTExpired) {
			t.Fatalf("negative window: %v", err)
		}
		clk.Advance(2 * time.Hour)
		if _, err := s.VerifyBreakoutTicket(tok, 24*time.Hour); !errors.Is(err, ErrJWTExpired) {
			t.Fatalf("window is capped: %v", err)
		}
	})

	t.Run("tampered", func(t *testing.T) {
		parts := strings.Split(tok, ".")
		parts[2] = parts[2][:len(parts[2])-2] + "AA"
		bad := strings.Join(parts, ".")
		if _, err := s.VerifyBreakoutTicket(bad, time.Hour); err == nil {
			t.Error("tampered ticket verified")
		}
	})
}

func TestAPIToken(t *testing.T) {
	s, clk, _ := t12New(t)
	tok, issued, err := s.IssueAPIToken(t12API())
	if err != nil {
		t.Fatal(err)
	}
	if !issued.ExpiresAt.Equal(clk.Now().Add(15*time.Minute)) || issued.JTI == "" {
		t.Fatalf("issued = %+v", issued)
	}
	got, err := s.VerifyAPIToken(tok)
	if err != nil {
		t.Fatal(err)
	}
	if got.PeerID != "peer-1" || got.SessionID != "sid-1" || got.Room != t12Room || got.Role != protocol.RoleGuest ||
		!got.HasScope(ScopeAI) || !got.HasScope(ScopeGIF) || !got.HasScope(ScopeTurn) || got.HasScope("x") || got.JTI != issued.JTI {
		t.Errorf("got %+v", got)
	}

	t.Run("narrow scope and no aliasing", func(t *testing.T) {
		c := t12API()
		c.Scope = []string{ScopeTurn}
		tk, out, err := s.IssueAPIToken(c)
		if err != nil {
			t.Fatal(err)
		}
		c.Scope[0] = ScopeAI
		g, _ := s.VerifyAPIToken(tk)
		if g.HasScope(ScopeAI) || !g.HasScope(ScopeTurn) || out.Scope[0] != ScopeTurn {
			t.Errorf("%+v", g)
		}
	})

	t.Run("invalid claims", func(t *testing.T) {
		for name, mod := range map[string]func(*APIClaims){
			"peer": func(c *APIClaims) { c.PeerID = "" }, "sid": func(c *APIClaims) { c.SessionID = "" },
			"room": func(c *APIClaims) { c.Room = "api" }, "role": func(c *APIClaims) { c.Role = "root" },
			"scope": func(c *APIClaims) { c.Scope = []string{"admin"} }, "dup": func(c *APIClaims) { c.Scope = []string{ScopeAI, ScopeAI} },
		} {
			c := t12API()
			mod(&c)
			if _, _, err := s.IssueAPIToken(c); !errors.Is(err, ErrServiceTokenSpec) {
				t.Errorf("%s: %v", name, err)
			}
		}
	})

	t.Run("expires after 15 minutes", func(t *testing.T) {
		clk.Advance(15*time.Minute + JWTLeeway + time.Second)
		if _, err := s.VerifyAPIToken(tok); !errors.Is(err, ErrJWTExpired) {
			t.Errorf("got %v", err)
		}
	})

	t.Run("forged scope with right key but bad content", func(t *testing.T) {
		w := &apiWire{SID: "s", Room: t12Room, Role: "guest", Scope: []string{"admin"}}
		w.RegisteredClaims = jwt.RegisteredClaims{
			Issuer: JWTSelfIssuer, Subject: "p", Audience: jwt.ClaimStrings{"api"}, ID: "j",
			ExpiresAt: jwt.NewNumericDate(clk.Now().Add(time.Minute)), IssuedAt: jwt.NewNumericDate(clk.Now()),
		}
		tk, err := signHS256(s.keyring, PurposeAPI, w)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.VerifyAPIToken(tk); !errors.Is(err, ErrJWTClaims) {
			t.Errorf("got %v", err)
		}
	})
}

func TestServiceTokensNoLeak(t *testing.T) {
	s, _, _ := t12New(t)
	for _, k := range t12Kinds(t, s) {
		err := k.verify(k.token + "x")
		if err == nil || strings.Contains(err.Error(), k.token) {
			t.Errorf("%s: %v", k.name, err)
		}
	}
	if _, err := NewServiceTokens(nil); !errors.Is(err, ErrJWTConfig) {
		t.Errorf("nil keyring: %v", err)
	}
}
