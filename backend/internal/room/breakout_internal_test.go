package room

import (
	"bytes"
	"fmt"
	"log/slog"
	"strings"
	"testing"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// A minted ticket and the private fields of a member are kept out of every rendering (fmt verbs and slog).
func TestBreakoutSecretsAreRedactedInEveryRendering(t *testing.T) {
	const secret = "TICKET-SECRET-VALUE"
	cases := map[string]any{
		"boSecret":   boSecret(secret),
		"deliver":    &boDeliverCmd{typ: "breakout.move", payload: protocol.BreakoutMoveOrder{Ticket: secret}},
		"member":     boMember{id: "p", uuid: secret, subject: secret},
		"forward":    boForwardCmd{child: "r", actor: boActor{m: boMember{id: "p", uuid: secret, subject: secret}}},
		"childEvent": ChildEvent{child: "r", members: []boMember{{id: "p", uuid: secret, subject: secret}}},
		"ban":        boBanCmd{e: banEntry{uuid: secret, subject: secret}},
	}
	for name, v := range cases {
		var buf bytes.Buffer
		slog.New(slog.NewTextHandler(&buf, nil)).Info("x", "v", v)
		for _, out := range []string{fmt.Sprint(v), fmt.Sprintf("%v", v), fmt.Sprintf("%+v", v), fmt.Sprintf("%#v", v), buf.String()} {
			if strings.Contains(out, secret) {
				t.Fatalf("%s renders the secret: %s", name, out)
			}
		}
	}
}
