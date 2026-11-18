package turn

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

const t15Secret = "t15-turn-secret-0123456789abcdef0123456789"

// Golden vectors computed independently with
// `printf %s "<username>" | openssl dgst -sha1 -hmac "<secret>" -binary | base64`,
// i.e. the coturn TURN REST API / use-auth-secret algorithm.
func TestTurnCredentials(t *testing.T) {
	cases := []struct {
		secret, username, want string
	}{
		{"north", "1433333333:alice", "B2w91Rne/PkH0Qv4V50g1p9LEmQ="},
		{"north", "1794868800:0193a1f2-7c1e-7b2a-9f00-1a2b3c4d5e6f", "8a+tbPyd57KnQC1dv4nAMnoPLc8="},
		{"a-much-longer-secret-0123456789abcdef", "1700000000:x", "HgkgkQ7nDEuSlZNrfq5YJu2bNSA="},
	}
	for _, c := range cases {
		if got := Password(config.Secret(c.secret), c.username); got != c.want {
			t.Errorf("Password(%q) = %q, want %q", c.username, got, c.want)
		}
	}
	if got := Password("", "1:x"); got != "" {
		t.Errorf("unset secret must yield no credential, got %q", got)
	}
	if got := Username(time.Unix(1794868800, 999), "peer"); got != "1794868800:peer" {
		t.Errorf("Username = %q", got)
	}
}

func TestTurnCredentialsIssuedMatchFormatOfProtocol(t *testing.T) {
	iss := NewIssuer(t15Source(t15Cfg()))
	now := time.Unix(1_700_000_000, 0)
	id := "0193a1f2-7c1e-7b2a-9f00-1a2b3c4d5e6f"
	cfg, _ := iss.Config(id, now, 0)
	if err := cfg.CheckInvariants(protocol.NewValidator()); err != nil {
		t.Fatalf("invariants: %v", err)
	}
	turn := cfg.Servers[1]
	wantUser := fmt.Sprintf("%d:%s", now.Add(12*time.Hour).Unix(), id)
	if turn.Username != wantUser || turn.Credential != Password(t15Cfg().Secret, wantUser) {
		t.Fatalf("unexpected credential for %+v", turn)
	}
	if cfg.ExpiresAt != now.Add(12*time.Hour).UnixMilli() {
		t.Fatalf("expiresAt = %d", cfg.ExpiresAt)
	}
}

// The static secret must not appear in anything that leaves the package.
func TestTurnEndpointNeverReturnsSecret(t *testing.T) {
	c := t15Cfg()
	iss := NewIssuer(t15Source(c))
	cfg, _ := iss.Config("0193a1f2-7c1e-7b2a-9f00-1a2b3c4d5e6f", time.Unix(1_700_000_000, 0), 0)
	raw, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	renderings := []string{
		string(raw),
		fmt.Sprintf("%v %+v %#v %s", c.Secret, c, c.Secret, c.Secret),
		slog.AnyValue(c.Secret).String(),
	}
	if e := ValidateURLs(config.TURNConfig{Secret: c.Secret, TURNURLs: []string{"turn:bad host"}}); e != nil {
		renderings = append(renderings, e.Error())
	}
	for _, s := range renderings {
		if strings.Contains(s, t15Secret) {
			t.Fatalf("secret leaked in %q", s)
		}
	}
}
