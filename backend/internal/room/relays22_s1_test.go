package room_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

// Seam S1 (P2-T22): every copy of a caption.*, file.*, player.* or geo.* relay that is addressed to a member goes through
// h.relayTo, the one place where the grace buffer of a member whose connection is down holds it. A copy queued with
// h.sendTo, h.sendFrame or h.broadcast, or written to a connection (Send), would be discarded for a member in grace. The
// four files may not mention any of them, as a call or as a method value (f := h.sendTo), nor reach for a connection
// (.conn). The ack of a request is not a relay: it is queued by h.respond, defined in member.go.
//
// Residual limit: this is a source scan of the four files only. A helper defined in another file of the package that
// sends on its own, and that one of these files calls under another name, is not seen; such a helper is a review matter.
func TestRelaysOfTheFourDomainsDeliverOnlyThroughRelayTo(t *testing.T) {
	banned := map[string]bool{"sendTo": true, "sendFrame": true, "broadcast": true, "Send": true, "conn": true}
	for _, name := range []string{"captions.go", "files.go", "player.go", "geo.go"} {
		f, err := parser.ParseFile(token.NewFileSet(), name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		relays := 0
		ast.Inspect(f, func(n ast.Node) bool {
			if sel, ok := n.(*ast.SelectorExpr); ok {
				switch {
				case banned[sel.Sel.Name]:
					t.Errorf("%s uses %s: a relay copy must go through h.relayTo", name, sel.Sel.Name)
				case sel.Sel.Name == "relayTo":
					relays++
				}
			}
			return true
		})
		if relays == 0 {
			t.Errorf("%s never uses relayTo", name)
		}
	}
}
