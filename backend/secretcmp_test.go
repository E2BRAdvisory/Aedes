package backend_test

// "No == on secret types" (05 P6-T08): secrets must be compared in constant time, never with ==, !=, bytes.Equal and friends.
// gosec has no rule for it and takes no custom rule without a fork; a golangci-lint ruleguard rule needs a DSL module and a rules
// file loaded at lint time. This test does the same job with the standard library only: it loads every package of the module with
// the real type checker (go list -export gives the export data of the dependencies, go/types checks the module's own sources) and
// walks the syntax trees with full type information. No new dependency, no tool to install, and it runs in `go test ./...`.
// (It lives in the module root as a test-only package: the project layout has no place for a package that only carries tests.)
//
// What is a secret type
//
//	config.Secret; any type whose declaration has the directive `//aedes:secret` in its doc comment; a type DEFINED on a secret
//	type (`type D config.Secret`); a struct or array that contains one (== on it compares the secret). Aliases are transparent.
//	A function or method whose doc has `//aedes:secret-result` yields a secret VALUE (e.g. auth.Keyring.Key returns []byte).
//
// What is reported
//
//	x == y, x != y, x < y ... when an operand is a secret value: a value of a secret type, a pointer receiver's Reveal(), the
//	  result of Reveal() or of a secret-result function, a conversion, slice or index of one (string(s), s.Reveal()[:], k[0]),
//	  or a local variable initialised from one of those;
//	switch s { case ...: } on a secret value, unless every case is the empty constant;
//	bytes.Equal/Compare/HasPrefix/HasSuffix/Contains/Index/Count, strings.EqualFold/Compare/HasPrefix/HasSuffix/Contains/Index/Count,
//	  slices.Equal/Compare/Contains/Index, maps.Equal, cmp.Compare, reflect.DeepEqual with a secret-bearing argument (a secret, a
//	  slice/array/map/pointer of secrets, or a Reveal()/conversion of one).
//
// What is allowed
//
//	s.Equal(candidate) (hashes both sides, then subtle.ConstantTimeCompare), subtle.ConstantTimeCompare, hmac.Equal, emptiness
//	tests against the constant "" (and nil), pointer identity, len(s.Reveal()), and a waiver.
//
// Waivers are the only exception mechanism, always inline and local: a comment `//aedes:allow-secret-compare <reason>` on the
// line of the comparison or, as a stand-alone comment, on the line above it. A waiver without a reason does not waive anything,
// a trailing waiver does not reach the next line, and a waiver that suppresses nothing fails the test (exceptions do not outlive
// the code they excuse). Test files are not part of the gate for ./... (assertions compare fixtures with expected literals), but
// they are type-checked and the fixtures prove that they would be reported.
//
// Limits (what this does NOT catch)
//
//	values that left the secret type without Reveal, a conversion, a slice or an index (a plain string copied through a function
//	call, a field of a struct, a map value, a channel); flow across function calls and returns (except `//aedes:secret-result`);
//	comparisons inside generic code (eq(a, b) with T comparable is not seen at the call), inside a library or behind an
//	interface method; sort.Strings / slices.Sort on revealed values (ordering, not equality, but still variable-time); map lookups
//	keyed by a secret (hashing, not comparison); reflection other than reflect.DeepEqual (any argument of type any is judged by its
//	static type); cgo and assembly. Plain `string` and `[]byte` secrets (an API key read from a header, a Slack token, a webhook
//	signature) are NOT secret types: the code that handles them must convert them to config.Secret or a marked type at the
//	boundary, or compare MACs with hmac.Equal. The gate cannot check that they do; the checklist rows of the tasks that deliver
//	those secrets say so.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/constant"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

const (
	modulePath         = "github.com/E2BRAdvisory/aedes/backend"
	secretMarker       = "aedes:secret"
	secretResultMarker = "aedes:secret-result"
	waiverMarker       = "aedes:allow-secret-compare"
	wantMarker         = "// want"
	listFields         = "ImportPath,Dir,Name,GoFiles,CgoFiles,TestGoFiles,XTestGoFiles,Export,Module,DepOnly,ForTest,Error"
	optionalTagsList   = "loadgen,sentry,ngrok"
)

// builtinSecretTypes are the secret types that exist without a marker.
var builtinSecretTypes = map[string]bool{
	modulePath + "/internal/config.Secret": true,
}

// forbiddenCalls are the equality-like functions that must not receive a secret-bearing argument.
var forbiddenCalls = func() map[string]bool {
	m := map[string]bool{
		"slices.Equal": true, "slices.Compare": true, "slices.Contains": true, "slices.Index": true,
		"maps.Equal": true, "cmp.Compare": true, "reflect.DeepEqual": true,
		"bytes.EqualFold": true,
	}
	for _, pkg := range []string{"bytes", "strings"} {
		for _, fn := range []string{"Equal", "Compare", "HasPrefix", "HasSuffix", "Contains", "ContainsAny", "Index", "IndexAny", "LastIndex", "Count", "EqualFold"} {
			m[pkg+"."+fn] = true
		}
	}
	return m
}()

type finding struct {
	Pos token.Position
	Msg string
}

func (f finding) String() string { return fmt.Sprintf("%s:%d: %s", f.Pos.Filename, f.Pos.Line, f.Msg) }

type listedPackage struct {
	ImportPath   string
	Dir          string
	Name         string
	GoFiles      []string
	CgoFiles     []string
	TestGoFiles  []string
	XTestGoFiles []string
	Export       string
	DepOnly      bool
	ForTest      string
	Module       *struct {
		Path      string
		Main      bool
		GoVersion string
	}
	Error *struct{ Err string }
}

type loadedFile struct {
	Name string
	File *ast.File
	Test bool // an _test.go file
}

type loadResult struct {
	pkgs []*loadedPackage
	fset *token.FileSet
}

type loadedPackage struct {
	ImportPath string
	Files      []loadedFile
	XTest      []loadedFile
	Types      *types.Package
	XTypes     *types.Package
	Info       *types.Info
	XInfo      *types.Info
	Partial    []string // type errors tolerated in external test packages
}

// goCommand returns the go tool found on PATH.
func goCommand(t *testing.T) string {
	t.Helper()
	path, err := exec.LookPath("go")
	if err != nil {
		t.Fatalf("the go tool is not on PATH: %v", err)
	}
	return path
}

// moduleRoot is the directory of backend/go.mod: the test-only package lives there, so it is the working directory.
func moduleRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(".")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("backend/go.mod not found at %s: %v", root, err)
	}
	return root
}

// load type-checks the module packages that match patterns, with the given build tags. Test files are included: the files of
// the package itself are checked together with it (strictly), external test packages are checked with the type errors that
// export_test.go style access would cause tolerated (reported through Partial, never silently).
func load(t *testing.T, tags string, patterns ...string) loadResult {
	t.Helper()
	root := moduleRoot(t)
	args := []string{"list", "-e", "-export", "-deps", "-test", "-json=" + listFields}
	if tags != "" {
		args = append(args, "-tags="+tags)
	}
	args = append(args, patterns...)
	cmd := exec.Command(goCommand(t), args...) // #nosec G204 -- fixed tool, fixed flags; patterns are constants of this test file
	cmd.Dir = root
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("go list: %v\n%s", err, stderr.String())
	}

	exports := map[string]string{}
	var mine []*listedPackage
	for dec := json.NewDecoder(bytes.NewReader(out)); ; {
		var p listedPackage
		if err := dec.Decode(&p); err == io.EOF {
			break
		} else if err != nil {
			t.Fatalf("decoding go list output: %v", err)
		}
		if p.ForTest != "" || strings.Contains(p.ImportPath, " [") || strings.HasSuffix(p.ImportPath, ".test") {
			continue // test variants: the plain package and its test files are checked below
		}
		if p.Export != "" {
			exports[p.ImportPath] = p.Export
		}
		if p.Module != nil && p.Module.Main && !p.DepOnly {
			if p.Error != nil {
				t.Fatalf("go list: %s: %s", p.ImportPath, p.Error.Err)
			}
			mine = append(mine, &p)
		}
	}
	if len(mine) == 0 {
		t.Fatalf("go list %v matched no package of %s", patterns, modulePath)
	}

	fset := token.NewFileSet()
	imp := importer.ForCompiler(fset, "gc", func(path string) (io.ReadCloser, error) {
		file, ok := exports[path]
		if !ok {
			return nil, fmt.Errorf("no export data for %q", path)
		}
		return os.Open(file) // #nosec G304 -- path comes from `go list -export`
	})

	parse := func(dir string, names []string, test bool) []loadedFile {
		var files []loadedFile
		for _, name := range names {
			full := filepath.Join(dir, name)
			f, err := parser.ParseFile(fset, full, nil, parser.ParseComments)
			if err != nil {
				t.Fatalf("parsing %s: %v", full, err)
			}
			files = append(files, loadedFile{Name: full, File: f, Test: test || strings.HasSuffix(name, "_test.go")})
		}
		return files
	}
	check := func(path string, files []loadedFile, version string, strict bool) (*types.Package, *types.Info, []string) {
		info := &types.Info{
			Types:      map[ast.Expr]types.TypeAndValue{},
			Defs:       map[*ast.Ident]types.Object{},
			Uses:       map[*ast.Ident]types.Object{},
			Selections: map[*ast.SelectorExpr]*types.Selection{},
		}
		var problems []string
		conf := types.Config{
			Importer:  imp,
			GoVersion: "go" + version,
			Error:     func(err error) { problems = append(problems, err.Error()) },
		}
		syntax := make([]*ast.File, len(files))
		for i, f := range files {
			syntax[i] = f.File
		}
		pkg, _ := conf.Check(path, fset, syntax, info)
		if strict && len(problems) > 0 {
			t.Fatalf("type-checking %s failed (the loader is out of step with the code):\n%s", path, strings.Join(problems, "\n"))
		}
		return pkg, info, problems
	}

	sort.Slice(mine, func(i, j int) bool { return mine[i].ImportPath < mine[j].ImportPath })
	result := loadResult{fset: fset}
	for _, p := range mine {
		if len(p.CgoFiles) > 0 {
			t.Logf("skipping %s: cgo files cannot be type-checked here", p.ImportPath)
			continue
		}
		version := strings.TrimPrefix(p.Module.GoVersion, "go")
		lp := &loadedPackage{ImportPath: p.ImportPath}
		lp.Files = append(parse(p.Dir, p.GoFiles, false), parse(p.Dir, p.TestGoFiles, true)...)
		if len(lp.Files) > 0 {
			lp.Types, lp.Info, _ = check(p.ImportPath, lp.Files, version, true)
		}
		if len(p.XTestGoFiles) > 0 {
			lp.XTest = parse(p.Dir, p.XTestGoFiles, true)
			var problems []string
			lp.XTypes, lp.XInfo, problems = check(p.ImportPath+"_test", lp.XTest, version, false)
			lp.Partial = problems
		}
		result.pkgs = append(result.pkgs, lp)
	}
	return result
}

// secretSet holds the secret types ("importpath.Name") and the functions whose result is a secret (types.Func.FullName).
type secretSet struct {
	types map[string]bool
	funcs map[string]bool
}

// secretNames collects the secret types and secret-result functions of the loaded packages.
func secretNames(pkgs []*loadedPackage) secretSet {
	set := secretSet{types: map[string]bool{}, funcs: map[string]bool{}}
	for k := range builtinSecretTypes {
		set.types[k] = true
	}
	for _, p := range pkgs {
		for _, lf := range p.Files {
			for _, decl := range lf.File.Decls {
				switch d := decl.(type) {
				case *ast.FuncDecl:
					if fn, ok := p.Info.Defs[d.Name].(*types.Func); ok && hasDirective(d.Doc, secretResultMarker) {
						set.funcs[fn.FullName()] = true
					}
				case *ast.GenDecl:
					if d.Tok != token.TYPE {
						continue
					}
					for _, spec := range d.Specs {
						ts := spec.(*ast.TypeSpec)
						doc := ts.Doc
						if doc == nil {
							doc = d.Doc
						}
						if hasDirective(doc, secretMarker) {
							set.types[p.ImportPath+"."+ts.Name.Name] = true
						}
					}
				}
			}
		}
	}
	// types defined on a secret type: `type D config.Secret`. Repeat until nothing new appears (D2 defined on D).
	for changed := true; changed; {
		changed = false
		for _, p := range pkgs {
			for _, lf := range p.Files {
				for _, decl := range lf.File.Decls {
					gen, ok := decl.(*ast.GenDecl)
					if !ok || gen.Tok != token.TYPE {
						continue
					}
					for _, spec := range gen.Specs {
						ts := spec.(*ast.TypeSpec)
						key := p.ImportPath + "." + ts.Name.Name
						if ts.Assign.IsValid() || set.types[key] {
							continue
						}
						if typeHasSecret(set, p.Info.TypeOf(ts.Type), false, map[types.Type]bool{}) {
							set.types[key] = true
							changed = true
						}
					}
				}
			}
		}
	}
	return set
}

func hasDirective(group *ast.CommentGroup, directive string) bool {
	if group == nil {
		return false
	}
	for _, c := range group.List {
		text := strings.TrimSpace(strings.TrimPrefix(c.Text, "//"))
		if text == directive || strings.HasPrefix(text, directive+" ") {
			return true
		}
	}
	return false
}

type analyzer struct {
	fset     *token.FileSet
	secrets  secretSet
	info     *types.Info
	vars     map[types.Object]bool // local variables initialised from a secret value
	waivers  map[string]map[int]*waiver
	analyzed map[string]bool // files whose syntax was inspected
	out      []finding
}

// isSecret: a value of this type compares a secret when used with ==.
func (a *analyzer) isSecret(t types.Type) bool {
	return typeHasSecret(a.secrets, t, false, map[types.Type]bool{})
}

// mentionsSecret: the type holds secrets, possibly behind a slice, array, map or pointer (argument of slices.Equal...).
func (a *analyzer) mentionsSecret(t types.Type) bool {
	return typeHasSecret(a.secrets, t, true, map[types.Type]bool{})
}

func typeHasSecret(set secretSet, t types.Type, containers bool, seen map[types.Type]bool) bool {
	if t == nil {
		return false
	}
	t = types.Unalias(t)
	if seen[t] {
		return false
	}
	seen[t] = true
	switch tt := t.(type) {
	case *types.Named:
		if obj := tt.Obj(); obj.Pkg() != nil && set.types[obj.Pkg().Path()+"."+obj.Name()] {
			return true
		}
		return typeHasSecret(set, tt.Underlying(), containers, seen)
	case *types.Struct:
		for i := 0; i < tt.NumFields(); i++ {
			if typeHasSecret(set, tt.Field(i).Type(), containers, seen) {
				return true
			}
		}
	case *types.Array:
		return typeHasSecret(set, tt.Elem(), containers, seen)
	case *types.Slice:
		return containers && typeHasSecret(set, tt.Elem(), containers, seen)
	case *types.Pointer:
		return containers && typeHasSecret(set, tt.Elem(), containers, seen)
	case *types.Map:
		return containers && (typeHasSecret(set, tt.Key(), containers, seen) || typeHasSecret(set, tt.Elem(), containers, seen))
	}
	return false
}

// secretValue reports whether the expression evaluates to a secret or to the clear-text of one.
func (a *analyzer) secretValue(e ast.Expr) bool {
	if tv, ok := a.info.Types[e]; ok && tv.Value != nil {
		return false // a constant is source text, not a runtime secret ("" in `s != ""` has the secret type too)
	}
	switch e := e.(type) {
	case *ast.ParenExpr:
		return a.secretValue(e.X)
	case *ast.SliceExpr: // s.Reveal()[:], k[1:]
		if a.secretValue(e.X) {
			return true
		}
	case *ast.IndexExpr: // k[0]: one byte of a secret
		if a.secretValue(e.X) {
			return true
		}
	case *ast.Ident:
		if obj := a.info.ObjectOf(e); obj != nil && a.vars[obj] {
			return true
		}
	case *ast.CallExpr:
		if tv, ok := a.info.Types[e.Fun]; ok && tv.IsType() { // conversion: string(s), []byte(s), any(s)
			return len(e.Args) == 1 && a.secretValue(e.Args[0])
		}
		if sel, ok := e.Fun.(*ast.SelectorExpr); ok {
			if s, ok := a.info.Selections[sel]; ok {
				if sel.Sel.Name == "Reveal" {
					recv := types.Unalias(s.Recv())
					if p, ok := recv.(*types.Pointer); ok { // p.Reveal() with p *config.Secret
						recv = p.Elem()
					}
					if a.isSecret(recv) {
						return true
					}
				}
				if fn, ok := s.Obj().(*types.Func); ok && a.secrets.funcs[fn.FullName()] {
					return true
				}
			}
		}
		if id, ok := e.Fun.(*ast.Ident); ok {
			if fn, ok := a.info.Uses[id].(*types.Func); ok && a.secrets.funcs[fn.FullName()] {
				return true
			}
		}
	}
	return a.isSecret(a.info.TypeOf(e))
}

// secretBearing: like secretValue, but containers of secrets count (arguments of slices.Equal and friends).
func (a *analyzer) secretBearing(e ast.Expr) bool {
	return a.secretValue(e) || a.mentionsSecret(a.info.TypeOf(e))
}

// emptinessTest: comparison with the constant "" or with nil leaks only whether a value is set.
func (a *analyzer) emptinessTest(e ast.Expr) bool {
	tv, ok := a.info.Types[e]
	if !ok {
		return false
	}
	if tv.IsNil() {
		return true
	}
	return tv.Value != nil && tv.Value.Kind() == constant.String && constant.StringVal(tv.Value) == ""
}

func (a *analyzer) report(pos token.Pos, format string, args ...any) {
	p := a.fset.Position(pos)
	if w := a.waiverFor(p); w != nil {
		w.Used = true
		if w.Reason != "" {
			return
		}
		format += " (the //" + waiverMarker + " comment has no reason, so it does not waive anything)"
	}
	a.out = append(a.out, finding{Pos: p, Msg: fmt.Sprintf(format, args...)})
}

type waiver struct {
	Pos      token.Position
	Reason   string
	Trailing bool // the comment follows code on its line, so it excuses that line only
	Used     bool
}

// waiverFor returns the waiver on the line of p, or a stand-alone waiver comment on the line above.
func (a *analyzer) waiverFor(p token.Position) *waiver {
	lines := a.waivers[p.Filename]
	if w, ok := lines[p.Line]; ok {
		return w
	}
	if w, ok := lines[p.Line-1]; ok && !w.Trailing {
		return w
	}
	return nil
}

func (a *analyzer) calleeName(call *ast.CallExpr) string {
	var id *ast.Ident
	switch fn := call.Fun.(type) {
	case *ast.SelectorExpr:
		id = fn.Sel
	case *ast.Ident:
		id = fn
	default:
		return ""
	}
	if fn, ok := a.info.Uses[id].(*types.Func); ok && fn.Pkg() != nil {
		return fn.Pkg().Path() + "." + fn.Name()
	}
	return ""
}

func (a *analyzer) markVariable(lhs ast.Expr, rhs ast.Expr) {
	id, ok := lhs.(*ast.Ident)
	if !ok || id.Name == "_" {
		return
	}
	if obj := a.info.ObjectOf(id); obj != nil && a.secretValue(rhs) {
		a.vars[obj] = true
	}
}

func (a *analyzer) visit(n ast.Node) bool {
	switch n := n.(type) {
	case *ast.AssignStmt:
		if len(n.Lhs) == len(n.Rhs) {
			for i := range n.Lhs {
				a.markVariable(n.Lhs[i], n.Rhs[i])
			}
		}
	case *ast.ValueSpec:
		if len(n.Names) == len(n.Values) {
			for i := range n.Names {
				a.markVariable(n.Names[i], n.Values[i])
			}
		}
	case *ast.BinaryExpr:
		switch n.Op {
		case token.EQL, token.NEQ, token.LSS, token.LEQ, token.GTR, token.GEQ:
			if (a.secretValue(n.X) && !a.emptinessTest(n.Y)) || (a.secretValue(n.Y) && !a.emptinessTest(n.X)) {
				a.report(n.OpPos, "comparison %q on a secret value is not constant time: use config.Secret.Equal or subtle.ConstantTimeCompare", n.Op.String())
			}
		}
	case *ast.SwitchStmt:
		if n.Tag != nil && a.secretValue(n.Tag) {
			for _, clause := range n.Body.List {
				for _, expr := range clause.(*ast.CaseClause).List {
					if !a.emptinessTest(expr) {
						a.report(n.Switch, "switch on a secret value compares it with == in every case: use config.Secret.Equal")
						return true
					}
				}
			}
		}
	case *ast.CallExpr:
		if name := a.calleeName(n); forbiddenCalls[name] {
			for _, arg := range n.Args {
				if a.secretBearing(arg) {
					a.report(n.Lparen, "%s on a secret value is not constant time: use config.Secret.Equal or subtle.ConstantTimeCompare", name)
					break
				}
			}
		}
	}
	return true
}

// analyze checks the files of every package; waivers are read from the comments of each file.
func analyze(pkgs []*loadedPackage, fset *token.FileSet, secrets secretSet, includeTests bool) []finding {
	var all []finding
	for _, p := range pkgs {
		for _, set := range []struct {
			files []loadedFile
			info  *types.Info
		}{{p.Files, p.Info}, {p.XTest, p.XInfo}} {
			if set.info == nil {
				continue
			}
			a := &analyzer{fset: fset, secrets: secrets, info: set.info, vars: map[types.Object]bool{}, waivers: map[string]map[int]*waiver{}, analyzed: map[string]bool{}}
			for _, lf := range set.files {
				a.collectWaivers(lf)
				if lf.Test && !includeTests {
					continue
				}
				a.analyzed[lf.Name] = true
				ast.Inspect(lf.File, a.visit)
			}
			for file, lines := range a.waivers {
				if !a.analyzed[file] {
					continue
				}
				for _, w := range lines {
					if !w.Used {
						a.out = append(a.out, finding{Pos: w.Pos, Msg: "//" + waiverMarker + " suppresses nothing: remove it (an exception must not outlive the code it excuses)"})
					}
				}
			}
			all = append(all, a.out...)
		}
	}
	sort.Slice(all, func(i, j int) bool {
		if all[i].Pos.Filename != all[j].Pos.Filename {
			return all[i].Pos.Filename < all[j].Pos.Filename
		}
		return all[i].Pos.Line < all[j].Pos.Line
	})
	return all
}

func (a *analyzer) collectWaivers(lf loadedFile) {
	var lines []string
	if data, err := os.ReadFile(lf.Name); err == nil { // #nosec G304 -- file name comes from the type-checked package list
		lines = strings.Split(string(data), "\n")
	}
	for _, group := range lf.File.Comments {
		for _, c := range group.List {
			text := strings.TrimSpace(strings.TrimPrefix(c.Text, "//"))
			if !strings.HasPrefix(text, waiverMarker) {
				continue
			}
			p := a.fset.Position(c.Slash)
			if a.waivers[p.Filename] == nil {
				a.waivers[p.Filename] = map[int]*waiver{}
			}
			trailing := p.Line-1 < len(lines) && strings.TrimSpace(lines[p.Line-1][:min(p.Column-1, len(lines[p.Line-1]))]) != ""
			a.waivers[p.Filename][p.Line] = &waiver{Pos: p, Reason: strings.TrimSpace(strings.TrimPrefix(text, waiverMarker)), Trailing: trailing}
		}
	}
}

// runCheck loads the packages once per tag set and merges the findings (a line seen with several tag sets is reported once).
func runCheck(t *testing.T, includeTests bool, patterns ...string) []finding {
	t.Helper()
	seen := map[string]bool{}
	var all []finding
	for _, tags := range []string{"", optionalTagsList} {
		loaded := load(t, tags, patterns...)
		pkgs := loaded.pkgs
		secrets := secretNames(pkgs)
		for _, p := range pkgs {
			for _, problem := range p.Partial {
				t.Logf("%s: external test package checked partially (%s)", p.ImportPath, problem)
			}
		}
		for _, f := range analyze(pkgs, loaded.fset, secrets, includeTests) {
			key := f.String()
			if !seen[key] {
				seen[key] = true
				all = append(all, f)
			}
		}
	}
	return all
}

// wantedLines returns, for a fixture file, the line numbers that end in `// want`.
func wantedLines(t *testing.T, file string) []int {
	t.Helper()
	data, err := os.ReadFile(file) // #nosec G304 -- fixture path built from a constant
	if err != nil {
		t.Fatal(err)
	}
	var lines []int
	for i, line := range strings.Split(string(data), "\n") {
		if strings.HasSuffix(strings.TrimSpace(line), wantMarker) {
			lines = append(lines, i+1)
		}
	}
	return lines
}

func TestSecretCompareDetectsForbiddenForms(t *testing.T) {
	root := moduleRoot(t)
	violation := filepath.Join(root, "testdata", "seccheck", "violation", "violation.go")
	want := wantedLines(t, violation)
	if len(want) < 15 {
		t.Fatalf("the fixture lost its expectations: %d lines marked", len(want))
	}

	findings := runCheck(t, true, "./testdata/seccheck/violation")
	var got []int
	for _, f := range findings {
		if f.Pos.Filename != violation {
			t.Errorf("finding in an unexpected file: %s", f)
			continue
		}
		got = append(got, f.Pos.Line)
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("reported lines differ from the `// want` lines\n got: %v\nwant: %v\nfindings:\n%s", got, want, joinFindings(findings))
	}
	for _, f := range findings {
		if !strings.Contains(f.Msg, "not constant time") && !strings.Contains(f.Msg, "compares it with ==") && !strings.Contains(f.Msg, "suppresses nothing") {
			t.Errorf("finding without guidance: %s", f)
		}
	}
}

func TestSecretCompareAcceptsAllowedForms(t *testing.T) {
	if findings := runCheck(t, true, "./testdata/seccheck/clean"); len(findings) > 0 {
		t.Fatalf("the allowed forms were reported:\n%s", joinFindings(findings))
	}
}

func TestSecretCompareWaiverNeedsAReason(t *testing.T) {
	findings := runCheck(t, true, "./testdata/seccheck/violation")
	for _, f := range findings {
		if strings.Contains(f.Msg, "has no reason") {
			return
		}
	}
	t.Fatalf("the reason-less waiver of the fixture was accepted silently:\n%s", joinFindings(findings))
}

// TestNoForbiddenSecretComparisons is the gate: the production code of the module compares no secret with ==, except where a
// `//aedes:allow-secret-compare <reason>` comment explains why no attacker can use the comparison as a timing oracle.
func TestNoForbiddenSecretComparisons(t *testing.T) {
	if findings := runCheck(t, false, "./..."); len(findings) > 0 {
		t.Fatalf("%d problem(s) with secret comparisons; use config.Secret.Equal or subtle.ConstantTimeCompare, or add an inline "+
			"//%s <reason> comment where the comparison is not an authentication check:\n%s", len(findings), waiverMarker, joinFindings(findings))
	}
}

func joinFindings(findings []finding) string {
	lines := make([]string, len(findings))
	for i, f := range findings {
		lines[i] = "  " + f.String()
	}
	return strings.Join(lines, "\n")
}
