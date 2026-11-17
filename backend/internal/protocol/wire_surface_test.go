package protocol

import (
	"bytes"
	"go/ast"
	"go/parser"
	"go/printer"
	"go/token"
	"go/types"
	"os"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// wireSurface lists, for the non-test source of the package, every exported type
// with its fields, Go types and struct tags (the JSON names, omitempty and tstype
// directives of the wire contract), every exported non-struct type with its
// underlying type, and every typed string constant (the values of the unions).
// Numeric limits are pinned by TestPayloadsLimitsMatchSpec.
//
// It pins the contract that the generated TypeScript will mirror: a refactor of
// helpers or constants cannot change a JSON name, a field type or a union value
// without this test failing. When a change of the contract is intended, run
//
//	AEDES_DUMP_WIRE_SURFACE=/abs/path/surface.txt go test -run TestWireSurface ./internal/protocol/
//
// and put the new listing in wireSurfaceWant, in the same commit as the change.
func wireSurface(t testing.TB, dir string) string {
	t.Helper()
	fset := token.NewFileSet()
	pkgs, err := parser.ParseDir(fset, dir, func(fi os.FileInfo) bool { return !strings.HasSuffix(fi.Name(), "_test.go") }, 0)
	if err != nil {
		t.Fatal(err)
	}
	expr := func(e ast.Expr) string {
		var b bytes.Buffer
		if err := printer.Fprint(&b, fset, e); err != nil {
			t.Fatal(err)
		}
		return b.String()
	}
	blocks := map[string][]string{}
	var files []*ast.File
	for _, p := range pkgs {
		for _, f := range p.Files {
			files = append(files, f)
			for _, d := range f.Decls {
				gd, ok := d.(*ast.GenDecl)
				if !ok {
					continue
				}
				switch gd.Tok {
				case token.TYPE:
					for _, sp := range gd.Specs {
						ts := sp.(*ast.TypeSpec)
						if !ts.Name.IsExported() {
							continue
						}
						name := ts.Name.Name
						st, isStruct := ts.Type.(*ast.StructType)
						if !isStruct {
							blocks[name] = []string{"type " + name + " " + expr(ts.Type)}
							continue
						}
						lines := []string{"type " + name + " struct"}
						for _, fl := range st.Fields.List {
							tag := ""
							if fl.Tag != nil {
								raw, err := strconv.Unquote(fl.Tag.Value)
								if err != nil {
									t.Fatal(err)
								}
								tag = " " + raw
							}
							if len(fl.Names) == 0 {
								lines = append(lines, "  "+name+".(embedded) "+expr(fl.Type)+tag)
							}
							for _, n := range fl.Names {
								if n.IsExported() {
									lines = append(lines, "  "+name+"."+n.Name+" "+expr(fl.Type)+tag)
								}
							}
						}
						blocks[name] = lines
					}
				}
			}
		}
	}
	// Imports are not resolved: a constant that depended on one would be reported
	// as invalid below, and none does.
	conf := types.Config{Importer: stubImporter{}, Error: func(error) {}}
	pkg, _ := conf.Check("protocol", fset, files, nil)
	var consts []string
	for _, n := range pkg.Scope().Names() {
		c, ok := pkg.Scope().Lookup(n).(*types.Const)
		if !ok || !c.Exported() {
			continue
		}
		if c.Type() == types.Typ[types.Invalid] {
			t.Fatalf("constant %s cannot be evaluated", n)
		}
		consts = append(consts, "const "+n+" "+types.TypeString(c.Type(), func(*types.Package) string { return "" })+" = "+c.Val().ExactString())
	}
	names := make([]string, 0, len(blocks))
	for n := range blocks {
		names = append(names, n)
	}
	sort.Strings(names)
	sort.Strings(consts)
	var out []string
	for _, n := range names {
		out = append(out, blocks[n]...)
	}
	out = append(out, consts...)
	return strings.Join(out, "\n") + "\n"
}

// stubImporter returns an empty package for every import.
type stubImporter struct{}

func (stubImporter) Import(path string) (*types.Package, error) {
	p := types.NewPackage(path, path[strings.LastIndex(path, "/")+1:])
	p.MarkComplete()
	return p, nil
}

func TestWireSurface(t *testing.T) {
	got := wireSurface(t, ".")
	if path := os.Getenv("AEDES_DUMP_WIRE_SURFACE"); path != "" {
		if err := os.WriteFile(path, []byte(got), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if got == wireSurfaceWant {
		return
	}
	gotLines, wantLines := strings.Split(got, "\n"), strings.Split(wireSurfaceWant, "\n")
	have := map[string]bool{}
	for _, l := range wantLines {
		have[l] = true
	}
	seen := map[string]bool{}
	for _, l := range gotLines {
		seen[l] = true
		if !have[l] {
			t.Errorf("added or changed in the wire surface: %s", l)
		}
	}
	for _, l := range wantLines {
		if !seen[l] {
			t.Errorf("removed or changed from the wire surface: %s", l)
		}
	}
	t.Fatal("the exported types, JSON tags or union values changed; see the lines above and update wireSurfaceWant if the contract change is intended")
}

// TestWireSurfaceDetector checks that the listing reacts to the changes it exists to catch.
func TestWireSurfaceDetector(t *testing.T) {
	dir := t.TempDir()
	write := func(src string) {
		if err := os.WriteFile(dir+"/a.go", []byte(src), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// src builds a package from its parts; the defaults are the baseline.
	src := func(key, field, union, limit, pattern, extra string) string {
		return "package a\ntype K string\nconst KA K = " + union + "\nconst Lim = " + limit + "\nconst Pat = " + pattern +
			"\ntype P struct {\n\tN " + field + " `json:" + key + "`\n\tk int\n}\n" + extra
	}
	base := func() string { return src(`"n,omitempty"`, "string", `"a"`, "2 + 3", "`^b$`", "") }
	write(base())
	want := wireSurface(t, dir)
	for name, variant := range map[string]string{
		"renamed JSON key":  src(`"m,omitempty"`, "string", `"a"`, "2 + 3", "`^b$`", ""),
		"dropped omitempty": src(`"n"`, "string", `"a"`, "2 + 3", "`^b$`", ""),
		"changed field":     src(`"n,omitempty"`, "int", `"a"`, "2 + 3", "`^b$`", ""),
		"changed union":     src(`"n,omitempty"`, "string", `"b"`, "2 + 3", "`^b$`", ""),
		"changed limit":     src(`"n,omitempty"`, "string", `"a"`, "2 * 3", "`^b$`", ""),
		"changed pattern":   src(`"n,omitempty"`, "string", `"a"`, "2 + 3", "`^a$`", ""),
		"new constant":      src(`"n,omitempty"`, "string", `"a"`, "2 + 3", "`^b$`", "const More = 1\n"),
	} {
		write(variant)
		if wireSurface(t, dir) == want {
			t.Errorf("%s is not reflected in the listing", name)
		}
	}
	// The same value spelled differently, and an unexported member, change nothing.
	write(src(`"n,omitempty"`, "string", `"a"`, "1 + 4", "`^b$`", "const unexportedLimit = 3\n"))
	if wireSurface(t, dir) != want {
		t.Error("an equal value or an unexported member changed the listing")
	}
}
