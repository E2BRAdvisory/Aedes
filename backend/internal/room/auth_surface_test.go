package room_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// The room domain may use the auth package for its value types and pure functions only
// (01 section 2.5: no I/O, no verification of tokens: the token service is a port, TokenService).
// This is the list of what it does use; adding to it is a design decision, not a convenience.
var roomAuthSelectors = map[string]string{
	"Principal":       "the verified identity (value)",
	"ConnectIdentity": "identity of the connect ticket (value)",
	"RoomPolicy":      "resolved access policy of a room (value)",
	"Decision":        "outcome of Evaluate (value)",
	"Evaluate":        "pure policy evaluation, no I/O, no allocation",
	"HasIdentity":     "pure predicate on a Principal",
	"SourceHostUser":  "constant: how a Principal was established",
	"APIClaims":       "claims handed to TokenService.IssueAPIToken (value)",
	"BreakoutClaims":  "claims returned by TokenService.VerifyBreakoutTicket (value)",
	"RoomKey":         "pure builder of the limiter key ip|room (access gates)",
}

func TestRoomUsesOnlyTheAllowedAuthSurface(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	used := map[string][]string{}
	fset := token.NewFileSet()
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		af, err := parser.ParseFile(fset, f, src, 0)
		if err != nil {
			t.Fatal(err)
		}
		alias := ""
		for _, imp := range af.Imports {
			if strings.HasSuffix(strings.Trim(imp.Path.Value, `"`), "/internal/auth") {
				alias = "auth"
				if imp.Name != nil {
					alias = imp.Name.Name
				}
			}
		}
		if alias == "" {
			continue
		}
		ast.Inspect(af, func(n ast.Node) bool {
			if sel, ok := n.(*ast.SelectorExpr); ok {
				if id, ok := sel.X.(*ast.Ident); ok && id.Name == alias {
					used[sel.Sel.Name] = append(used[sel.Sel.Name], f)
				}
			}
			return true
		})
	}
	var extra []string
	for name, in := range used {
		if _, ok := roomAuthSelectors[name]; !ok {
			extra = append(extra, "auth."+name+" in "+strings.Join(in, ", "))
		}
	}
	sort.Strings(extra)
	if len(extra) > 0 {
		t.Fatalf("room uses auth surface that is not allowed (value types and pure functions only):\n%s", strings.Join(extra, "\n"))
	}
	if len(used) == 0 {
		t.Fatal("found no use of auth in room: the test is looking in the wrong place")
	}
}
