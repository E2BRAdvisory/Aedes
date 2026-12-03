package backend_test

// The security gates of the AI gateway that are not in internal/ai (P3-T14, [03] 7.4):
//
//   - TestAIRevealGate: who may read a key. [03] 7.4 says "only client.go and byok.go may call Reveal()", and [05] checks it
//     with a grep over all of backend/internal that cannot pass as written: Reveal() is how webhook, notify, auth, turn,
//     tunnel, gif, api/apikey.go and the Sentry setup read their own secrets. The intent is about the keys of the AI
//     providers, so the gate has two rules, checked on the typed syntax tree of the production code (build tags included):
//
//     1. in the AI path (internal/ai, internal/api/v1_ai*.go, internal/signaling/*ai*.go, internal/room/ai*.go,
//     cmd/server/ai*.go) only ai/client.go and ai/byok.go read a config.Secret (on any secret): by the call Reveal(),
//     by the same method as a method value (f := k.Reveal) or a method expression (config.Secret.Reveal(k)), by a
//     conversion to string, []byte or []rune, by an index or a slice expression, or by a range over it;
//     2. outside the AI path nobody reads, in any of those ways, a key of a provider or of a custom endpoint: on a value reached
//     through a type of internal/ai, or through config.ProviderConfig, config.BYOKConfig or config.AIConfig. The two
//     files of internal/config that do (the migration of the legacy variables, the check of the header values) are
//     listed with their reason, and a listed file that stops needing it fails the test.
//
//     Known limits. The gate cannot follow a key copied into a local variable of type config.Secret and revealed there,
//     nor a key handed to a generic helper constrained by ~string (the conversion happens inside the helper, on a type
//     parameter, not on config.Secret), nor reflect (reflect.ValueOf(k).String()). Those are review matters, and the
//     redaction family of internal/ai (TestRedaction*) is what would show a key that reached an output.
//   - TestAISecurityGateFamiliesExist: `-run 'Test(Redaction|SSRF)' ./internal/ai/...` selects at least one test of each
//     family, so that a rename cannot turn the required check into an empty one.
//   - TestAIGateIsInTheReleaseChecklist: every verification is run by hand before a release tag (there is no CI), so the
//     checklist of the release (docs/release-checklist.md) must carry that command and the script that proves that no test
//     of the families was skipped: a gate nobody is told to run does not gate.

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

const (
	configPkg = modulePath + "/internal/config"
	aiPkg     = modulePath + "/internal/ai"
)

type revealPolicy struct {
	// aiPath reports whether a file (relative to the module root, slash separated) is in the AI path.
	aiPath func(rel string) bool
	// allowed are the files that may reveal an AI key, with the reason.
	allowed map[string]string
}

var aiRevealPolicy = revealPolicy{
	aiPath: func(rel string) bool {
		base := filepath.Base(rel)
		switch {
		case strings.HasPrefix(rel, "internal/ai/"):
			return true
		case strings.HasPrefix(rel, "internal/api/") && strings.HasPrefix(base, "v1_ai"):
			return true
		case strings.HasPrefix(rel, "internal/signaling/") && strings.Contains(base, "ai"):
			return true
		case strings.HasPrefix(rel, "internal/room/") && strings.HasPrefix(base, "ai"):
			return true
		case strings.HasPrefix(rel, "cmd/server/") && strings.HasPrefix(base, "ai"):
			return true
		}
		return false
	},
	allowed: map[string]string{
		"internal/ai/client.go": "builds the Authorization header and the list of literals to scrub from upstream text",
		"internal/ai/byok.go":   "the BYOK front: validates the key of the request",
		// the two owners of the type outside the AI path
		"internal/config/legacy_ai.go":   "copies the key of a legacy MiroTalk variable into the provider that replaces it",
		"internal/config/validate_ai.go": "checks the value of a header for line breaks before it is ever sent",
	},
}

type revealFinding struct {
	pos  token.Position
	rel  string
	what string
}

func (f revealFinding) String() string { return fmt.Sprintf("%s:%d: %s", f.rel, f.pos.Line, f.what) }

// isSecretType reports whether t is config.Secret.
func isSecretType(t types.Type) bool {
	if t == nil {
		return false
	}
	named, ok := t.(*types.Named)
	return ok && named.Obj().Pkg() != nil && named.Obj().Pkg().Path() == configPkg && named.Obj().Name() == "Secret"
}

// isSecretRevealSel reports whether sel names the method config.Secret.Reveal: called (k.Reveal()), taken as a method
// value (f := k.Reveal) or as a method expression (config.Secret.Reveal).
func isSecretRevealSel(info *types.Info, sel *ast.SelectorExpr) bool {
	if sel.Sel.Name != "Reveal" {
		return false
	}
	fn, ok := info.Uses[sel.Sel].(*types.Func)
	if !ok || fn.Pkg() == nil || fn.Pkg().Path() != configPkg {
		return false
	}
	sig, ok := fn.Type().(*types.Signature)
	if !ok || sig.Recv() == nil {
		return false
	}
	t := sig.Recv().Type()
	if p, ok := t.(*types.Pointer); ok {
		t = p.Elem()
	}
	return isSecretType(t)
}

// isRawConversionTarget reports whether t is a type that carries the bytes of a secret out of its type: string,
// []byte, []rune (or a named type over them).
func isRawConversionTarget(t types.Type) bool {
	if t == nil || isSecretType(t) {
		return false
	}
	switch u := t.Underlying().(type) {
	case *types.Basic:
		return u.Info()&types.IsString != 0
	case *types.Slice:
		b, ok := u.Elem().Underlying().(*types.Basic)
		return ok && (b.Kind() == types.Byte || b.Kind() == types.Rune)
	}
	return false
}

// secretRead describes one way of getting the content of a config.Secret out of its type.
type secretRead struct {
	pos  token.Pos
	recv ast.Expr // the secret that is read; nil when it cannot be traced (a method expression that is not called)
	what string
}

// secretReads returns the reads of a secret that the node n is. Besides the call k.Reveal(), these are the ways around
// it that the type system allows: the method value (f := k.Reveal), the method expression (config.Secret.Reveal(k)), a
// conversion to string, []byte or []rune, the builtins copy and append, an index or a slice expression, and a range
// over the secret.
// methodExprArg maps a method expression to the first argument of the call that applies it.
func secretReads(info *types.Info, n ast.Node, methodExprArg map[*ast.SelectorExpr]ast.Expr) (secretRead, bool) {
	typeOf := func(e ast.Expr) types.Type {
		if tv, ok := info.Types[e]; ok {
			return tv.Type
		}
		return nil
	}
	switch x := n.(type) {
	case *ast.SelectorExpr:
		if !isSecretRevealSel(info, x) {
			return secretRead{}, false
		}
		if s, ok := info.Selections[x]; ok && s.Kind() == types.MethodExpr {
			return secretRead{x.Pos(), methodExprArg[x], "Reveal as a method expression"}, true
		}
		return secretRead{x.Pos(), x.X, "Reveal()"}, true
	case *ast.CallExpr:
		if tv, ok := info.Types[x.Fun]; ok && tv.IsType() && len(x.Args) == 1 && isSecretType(typeOf(x.Args[0])) && isRawConversionTarget(tv.Type) {
			return secretRead{x.Pos(), x.Args[0], "a conversion of the secret to " + tv.Type.String()}, true
		}
		// copy(dst, k) and append(b, k...) move the bytes of a string-typed secret into a []byte
		if id, ok := ast.Unparen(x.Fun).(*ast.Ident); ok {
			if bi, ok := info.Uses[id].(*types.Builtin); ok && (bi.Name() == "copy" || bi.Name() == "append") {
				for _, a := range x.Args {
					if isSecretType(typeOf(a)) {
						return secretRead{x.Pos(), a, "the builtin " + bi.Name() + " on the secret"}, true
					}
				}
			}
		}
	case *ast.IndexExpr:
		if isSecretType(typeOf(x.X)) {
			return secretRead{x.Pos(), x.X, "an index expression on the secret"}, true
		}
	case *ast.SliceExpr:
		if isSecretType(typeOf(x.X)) {
			return secretRead{x.Pos(), x.X, "a slice expression on the secret"}, true
		}
	case *ast.RangeStmt:
		if isSecretType(typeOf(x.X)) {
			return secretRead{x.Pos(), x.X, "a range over the secret"}, true
		}
	}
	return secretRead{}, false
}

// aiKeyOwner reports whether t is a type that holds the key material of a provider or of a custom endpoint.
func aiKeyOwner(t types.Type) bool {
	if p, ok := t.(*types.Pointer); ok {
		t = p.Elem()
	}
	named, ok := t.(*types.Named)
	if !ok || named.Obj().Pkg() == nil {
		return false
	}
	switch path := named.Obj().Pkg().Path(); path {
	case aiPkg:
		return true
	case configPkg:
		switch named.Obj().Name() {
		case "ProviderConfig", "BYOKConfig", "AIConfig":
			return true
		}
	}
	return false
}

// reachedFromAIKey walks the receiver of Reveal (selectors, index expressions, parentheses, dereferences) looking for a
// step that goes through a type that owns AI keys.
func reachedFromAIKey(info *types.Info, e ast.Expr) bool {
	for {
		switch x := e.(type) {
		case *ast.SelectorExpr:
			if tv, ok := info.Types[x.X]; ok && aiKeyOwner(tv.Type) {
				return true
			}
			e = x.X
		case *ast.IndexExpr:
			e = x.X
		case *ast.ParenExpr:
			e = x.X
		case *ast.StarExpr:
			e = x.X
		case *ast.UnaryExpr:
			e = x.X
		case *ast.CallExpr:
			return false
		default:
			return false
		}
	}
}

// revealFindings applies the two rules to the production files of pkgs. used collects the allowed files that were needed.
func revealFindings(pkgs []*loadedPackage, fset *token.FileSet, root string, pol revealPolicy, used map[string]bool) []revealFinding {
	var out []revealFinding
	for _, p := range pkgs {
		for _, lf := range p.Files {
			if lf.Test {
				continue
			}
			rel, err := filepath.Rel(root, lf.Name)
			if err != nil {
				continue
			}
			rel = filepath.ToSlash(rel)
			methodExprArg := map[*ast.SelectorExpr]ast.Expr{}
			ast.Inspect(lf.File, func(n ast.Node) bool {
				if call, ok := n.(*ast.CallExpr); ok && len(call.Args) > 0 { // visited before its function: records the receiver of a method expression
					if sel, ok := ast.Unparen(call.Fun).(*ast.SelectorExpr); ok {
						methodExprArg[sel] = call.Args[0]
					}
				}
				rd, ok := secretReads(p.Info, n, methodExprArg)
				if !ok {
					return true
				}
				_, allowed := pol.allowed[rel]
				pos := fset.Position(rd.pos)
				switch inAI := pol.aiPath(rel); {
				case inAI && allowed:
					used[rel] = true
				case inAI:
					out = append(out, revealFinding{pos, rel, rd.what + " in the AI path outside ai/client.go and ai/byok.go: only the client and the BYOK front may read a key"})
				case rd.recv == nil || reachedFromAIKey(p.Info, rd.recv):
					if allowed {
						used[rel] = true
					} else {
						out = append(out, revealFinding{pos, rel, rd.what + " on the key of an AI provider or of a custom endpoint, outside the AI path"})
					}
				}
				return true
			})
		}
	}
	return out
}

func revealRun(t *testing.T, root string, pol revealPolicy, tags string, patterns ...string) ([]revealFinding, map[string]bool) {
	t.Helper()
	loaded := load(t, tags, patterns...)
	used := map[string]bool{}
	return revealFindings(loaded.pkgs, loaded.fset, root, pol, used), used
}

func joinReveal(fs []revealFinding) string {
	var sb strings.Builder
	for _, f := range fs {
		sb.WriteString(f.String() + "\n")
	}
	return sb.String()
}

// The gate: the production code of the module, with and without the optional build tags.
func TestAIRevealGate(t *testing.T) {
	root := moduleRoot(t)
	allUsed := map[string]bool{}
	seen := map[string]bool{}
	var all []revealFinding
	for _, tags := range []string{"", optionalTagsList} {
		fs, used := revealRun(t, root, aiRevealPolicy, tags, "./...")
		for k := range used {
			allUsed[k] = true
		}
		for _, f := range fs {
			if !seen[f.String()] {
				seen[f.String()] = true
				all = append(all, f)
			}
		}
	}
	if len(all) > 0 {
		t.Fatalf("%d problem(s): the key of an AI provider or of a custom endpoint is read outside ai/client.go and ai/byok.go\n%s", len(all), joinReveal(all))
	}
	var stale []string
	for f := range aiRevealPolicy.allowed {
		if f == "internal/ai/byok.go" {
			continue // allowed by [03] 7.4, but today it keeps the key as a config.Secret and never reveals it
		}
		if !allUsed[f] {
			stale = append(stale, f)
		}
	}
	sort.Strings(stale)
	if len(stale) > 0 {
		t.Fatalf("allowed files that no longer call Reveal on an AI key (remove them from the list): %v", stale)
	}
	if !allUsed["internal/ai/client.go"] {
		t.Fatalf("the client is the one place that reveals a key and the gate did not see it do so: the gate is blind")
	}
}

// The fixtures: what the gate must report, and what it must leave alone.
func TestAIRevealGateDetects(t *testing.T) {
	root := moduleRoot(t)
	pol := revealPolicy{
		aiPath: func(rel string) bool { return strings.HasPrefix(rel, "testdata/revealcheck/aipath/") },
		allowed: map[string]string{
			"testdata/revealcheck/aipath/client.go": "the fixture's client",
		},
	}
	for _, dir := range []string{"violation", "aipath"} {
		file := filepath.Join(root, "testdata", "revealcheck", dir, map[string]string{"violation": "violation.go", "aipath": "other.go"}[dir])
		want := wantedLines(t, file)
		if len(want) == 0 {
			t.Fatalf("the fixture %s lost its expectations", dir)
		}
		fs, _ := revealRun(t, root, pol, "", "./testdata/revealcheck/"+dir)
		var got []int
		for _, f := range fs {
			if f.pos.Filename != file {
				t.Errorf("finding in an unexpected file: %s", f)
				continue
			}
			got = append(got, f.pos.Line)
		}
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Errorf("%s: reported lines differ from the `// want` lines\n got: %v\nwant: %v\nfindings:\n%s", dir, got, want, joinReveal(fs))
		}
	}
	if fs, used := revealRun(t, root, pol, "", "./testdata/revealcheck/clean"); len(fs) > 0 || len(used) != 0 {
		t.Fatalf("a secret that is not an AI key was reported:\n%s", joinReveal(fs))
	}
	if _, used := revealRun(t, root, pol, "", "./testdata/revealcheck/aipath"); !used["testdata/revealcheck/aipath/client.go"] {
		t.Fatal("the allowed client of the fixture was not recognised: the allow list proves nothing")
	}
}

// ---- the release checklist carries the gate ----

func goTestFuncs(t *testing.T, dir string) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(dir, "*_test.go"))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	fset := token.NewFileSet()
	for _, f := range files {
		af, err := parser.ParseFile(fset, f, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range af.Decls {
			if fd, ok := d.(*ast.FuncDecl); ok && fd.Recv == nil && strings.HasPrefix(fd.Name.Name, "Test") {
				names = append(names, fd.Name.Name)
			}
		}
	}
	return names
}

func TestAISecurityGateFamiliesExist(t *testing.T) {
	names := goTestFuncs(t, filepath.Join(moduleRoot(t), "internal", "ai"))
	var redaction, ssrf int
	for _, n := range names {
		switch {
		case strings.HasPrefix(n, "TestRedaction"):
			redaction++
		case strings.HasPrefix(n, "TestSSRF"):
			ssrf++
		}
	}
	// the floor is what the gate had when it was written: a family that shrinks below it was gutted, not renamed
	if redaction < 8 {
		t.Errorf("`-run Test(Redaction|SSRF)` selects %d TestRedaction* tests in internal/ai, want at least 8", redaction)
	}
	if ssrf < 8 {
		t.Errorf("`-run Test(Redaction|SSRF)` selects %d TestSSRF* tests in internal/ai, want at least 8", ssrf)
	}
	// the families outside internal/ai that the same command of the release checklist runs
	for _, dir := range []string{filepath.Join("internal", "api"), filepath.Join("cmd", "server")} {
		var n int
		for _, name := range goTestFuncs(t, filepath.Join(moduleRoot(t), dir)) {
			if strings.HasPrefix(name, "TestRedaction") {
				n++
			}
		}
		if n == 0 {
			t.Errorf("%s has no TestRedaction* test: the REST/WebSocket side of the gate is gone", dir)
		}
	}
}

// The gate of [03] 7.4 as the release checklist spells it: the plain command for internal/ai, and the script that runs the two families
// in every package with -v and requires `--- PASS` (never `--- SKIP`) for each test they define.
const (
	aiGateCommand = "go -C backend test -race -count=1 -run 'Test(Redaction|SSRF)' ./internal/ai/..."
	aiGateScript  = "scripts/release/check-security-gates.sh"
)

func TestAIGateIsInTheReleaseChecklist(t *testing.T) {
	data, err := os.ReadFile(filepath.Join(repoRoot(t), "docs", "release-checklist.md")) // #nosec G304 -- fixed path under the repository
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{aiGateCommand, aiGateScript} {
		if !strings.Contains(string(data), want) {
			t.Errorf("docs/release-checklist.md does not carry %q: the release would not run the AI gate", want)
		}
	}
	script, err := os.ReadFile(filepath.Join(repoRoot(t), filepath.FromSlash(aiGateScript))) // #nosec G304 -- fixed path under the repository
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"-run '^Test(Redaction|SSRF)' ./...", "--- PASS", "--- SKIP"} {
		if !strings.Contains(string(script), want) {
			t.Errorf("%s does not contain %q: it would not prove that the families passed and none was skipped", aiGateScript, want)
		}
	}
}
