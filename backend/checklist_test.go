package backend_test

// TestSecurityChecklist keeps docs/security-checklist.md honest (05 P6-T08): every subsection of section 4 of the architecture
// document has rows, and a row marked `covered` points only to verifications that still exist. A reference is `path::Name`
// relative to the repository root, resolved by the kind of file, so that a comment can never satisfy it:
//
//	*.go                     `func Name(` exists at the start of a line;
//	*.ts, *.tsx, *.mjs, *.js a test title: Name occurs in the string of an it(...), test(...) or describe(...) call, or Name is a
//	                         quoted object key (an ESLint rule);
//	.github/workflows/*.yml  Name is a job id (`  Name:`) or a step name (`- name: Name...`);
//	*.yml, *.yaml            Name is a list item (`- Name`) or a key (`Name:`);
//	*.tsv                    a row whose first column is Name;
//	*.conf                   a directive that starts with Name (comments do not count);
//	*.md                     Name is the text of a heading (a stable anchor: rewording a bullet or a command cannot break it);
//	anything else            the text occurs in a non-comment line.
//
// `pending` rows are checked for shape only (their references are the planned names), and the ones whose references already
// exist are logged so that they get promoted.

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

const checklistRelPath = "docs/security-checklist.md"

var (
	checklistIDPattern   = regexp.MustCompile(`^(S4\.[1-8]|SC)-\d{2}$`)
	checklistTaskPattern = regexp.MustCompile(`P[1-6]-T\d{2}`)
	checklistRefPattern  = regexp.MustCompile("`([^`]+)`")
	specSectionPattern   = regexp.MustCompile(`(?m)^### 4\.(\d+) `)
	specTaskPattern      = regexp.MustCompile(`(?m)^#### (P[1-6]-T\d{2}) `)
)

type checklistRow struct {
	Line     int
	ID       string
	Text     string
	Refs     []checklistRef
	Tasks    []string
	Covered  bool
	PendingT string
}

type checklistRef struct{ Path, Name string }

// repoRoot is the directory that holds backend/ (the test-only package lives in backend/, the module root).
func repoRoot(t *testing.T) string {
	t.Helper()
	return filepath.Clean(filepath.Join(moduleRoot(t), ".."))
}

// splitCells splits a markdown table row on the pipes that are not escaped with a backslash.
func splitCells(line string) []string {
	var cells []string
	var cur strings.Builder
	for i := 0; i < len(line); i++ {
		switch {
		case line[i] == '\\' && i+1 < len(line) && line[i+1] == '|':
			cur.WriteByte('|')
			i++
		case line[i] == '|':
			cells = append(cells, strings.TrimSpace(cur.String()))
			cur.Reset()
		default:
			cur.WriteByte(line[i])
		}
	}
	cells = append(cells, strings.TrimSpace(cur.String()))
	if len(cells) >= 2 && cells[0] == "" && cells[len(cells)-1] == "" {
		cells = cells[1 : len(cells)-1]
	}
	return cells
}

func parseChecklist(text string) ([]checklistRow, []string) {
	var rows []checklistRow
	var problems []string
	fail := func(format string, args ...any) { problems = append(problems, fmt.Sprintf(format, args...)) }
	inTables := text != "" && !strings.Contains(text, "\n## ") && !strings.HasPrefix(text, "#") // a bare row (unit tests of the parser)
	for i, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "## ") {
			inTables = strings.HasPrefix(line, "## Section 4.") || strings.HasPrefix(line, "## Supply chain")
			continue
		}
		// every table row of a checklist section is a row, whatever its id: a mistyped id must be reported, not skipped
		if !inTables || !strings.HasPrefix(line, "|") {
			continue
		}
		if first := splitCells(line)[0]; first == "ID" || strings.Trim(first, "-: ") == "" {
			continue // header and separator
		}
		where := checklistRelPath + ":" + strconv.Itoa(i+1)
		cells := splitCells(line)
		if len(cells) != 5 {
			fail("%s: expected 5 columns (ID, requirement, verified by, task, status), found %d", where, len(cells))
			continue
		}
		row := checklistRow{Line: i + 1, ID: cells[0], Text: cells[1]}
		if !checklistIDPattern.MatchString(row.ID) {
			fail("%s: id %q does not match S4.<1-8>-nn or SC-nn", where, row.ID)
		}
		if len(row.Text) < 20 {
			fail("%s: %s has no requirement text", where, row.ID)
		}
		for _, m := range checklistRefPattern.FindAllStringSubmatch(cells[2], -1) {
			path, name, ok := strings.Cut(m[1], "::")
			if !ok || path == "" || name == "" {
				fail("%s: %s: reference %q is not `path::Name`", where, row.ID, m[1])
				continue
			}
			if filepath.IsAbs(path) || strings.Contains(path, "..") || strings.HasPrefix(path, "docs/architecture/") {
				fail("%s: %s: reference path %q must be repository-relative and inside the repository (docs/architecture is not tracked)", where, row.ID, path)
				continue
			}
			row.Refs = append(row.Refs, checklistRef{Path: path, Name: name})
		}
		if len(row.Refs) == 0 {
			fail("%s: %s names no verification", where, row.ID)
		}
		// the task cell is `Pn-Tnn short name`, comma separated: only the ids matter here
		row.Tasks = checklistTaskPattern.FindAllString(cells[3], -1)
		if len(row.Tasks) == 0 {
			fail("%s: %s: no task id (Pn-Tnn) in %q", where, row.ID, cells[3])
		}
		switch status := cells[4]; {
		case status == "covered":
			row.Covered = true
		case strings.HasPrefix(status, "pending "):
			row.PendingT = strings.TrimSpace(strings.TrimPrefix(status, "pending "))
			if !contains(row.Tasks, row.PendingT) {
				fail("%s: %s: pending task %q is not one of its tasks %v", where, row.ID, row.PendingT, row.Tasks)
			}
		default:
			fail("%s: %s: status %q is neither `covered` nor `pending <task>`", where, row.ID, status)
		}
		rows = append(rows, row)
	}
	return rows, problems
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

// refExists reports whether the reference resolves to the named test, check, step or rule (see the header of this file).
func refExists(root string, r checklistRef) (bool, string) {
	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(r.Path))) // #nosec G304 -- path validated as repository-relative by parseChecklist
	if err != nil {
		return false, "file not found"
	}
	text := string(data)
	quoted := regexp.QuoteMeta(r.Name)
	var re *regexp.Regexp
	switch ext := strings.ToLower(filepath.Ext(r.Path)); {
	case ext == ".go":
		re = regexp.MustCompile(`(?m)^func ` + quoted + `\(`)
	case ext == ".ts" || ext == ".tsx" || ext == ".mjs" || ext == ".js":
		text = dropCommentLines(text, "//", "/*", "*")
		re = regexp.MustCompile(`(?m)(?:\b(?:it|test|describe)(?:\.\w+)*\(\s*['"` + "`" + `][^'"` + "`" + `\n]*` + quoted + `|^\s*['"]` + quoted + `['"]\s*:)`)
	case strings.HasPrefix(r.Path, ".github/workflows/") && (ext == ".yml" || ext == ".yaml"):
		re = regexp.MustCompile(`(?m)(?:^\s*-\s+name:\s*['"]?` + quoted + `|^ {2}` + quoted + `:\s*$)`)
	case ext == ".yml" || ext == ".yaml":
		re = regexp.MustCompile(`(?m)^\s*(?:-\s+)?` + quoted + `(?:\s*:|\s*$)`)
	case ext == ".md":
		re = regexp.MustCompile(`(?m)^#{1,6}[ \t]+` + quoted + `[ \t]*$`)
	case ext == ".tsv":
		re = regexp.MustCompile(`(?m)^` + quoted + `\t`)
	case ext == ".conf":
		re = regexp.MustCompile(`(?m)^\s*` + quoted)
	default:
		re = regexp.MustCompile(`(?m)^[^#/\n]*` + quoted)
	}
	if !re.MatchString(text) {
		return false, "not found as a test, step, rule or directive (a mention in a comment does not count)"
	}
	return true, ""
}

func TestSecurityChecklist(t *testing.T) {
	root := repoRoot(t)
	data, err := os.ReadFile(filepath.Join(root, checklistRelPath)) // #nosec G304 -- constant path
	if err != nil {
		t.Fatalf("%s is mandatory (tracked, public): %v", checklistRelPath, err)
	}
	rows, problems := parseChecklist(string(data))
	for _, problem := range problems {
		t.Error(problem)
	}
	if len(rows) < 40 {
		t.Fatalf("the checklist has %d rows: rows were lost", len(rows))
	}

	seen := map[string]int{}
	sections := map[string]int{}
	covered, pending := 0, 0
	for _, row := range rows {
		if first, dup := seen[row.ID]; dup {
			t.Errorf("%s:%d: id %s already used on line %d", checklistRelPath, row.Line, row.ID, first)
		}
		seen[row.ID] = row.Line
		if i := strings.Index(row.ID, "-"); i > 0 {
			sections[row.ID[:i]]++
		}
		if row.Covered {
			covered++
			for _, ref := range row.Refs {
				if ok, why := refExists(root, ref); !ok {
					t.Errorf("%s:%d: %s is `covered` but %s::%s does not exist (%s): restore the test or set the row to `pending <task>`", checklistRelPath, row.Line, row.ID, ref.Path, ref.Name, why)
				}
			}
			continue
		}
		pending++
		allThere := true
		for _, ref := range row.Refs {
			if ok, _ := refExists(root, ref); !ok {
				allThere = false
			}
		}
		if allThere {
			t.Logf("%s is `pending %s` but every reference already exists: promote it to `covered`", row.ID, row.PendingT)
		}
	}
	for n := 1; n <= 8; n++ {
		if key := "S4." + strconv.Itoa(n); sections[key] == 0 {
			t.Errorf("subsection 4.%d of the architecture document has no row (%s-nn)", n, key)
		}
	}
	t.Logf("%d rows: %d covered, %d pending", len(rows), covered, pending)
}

// TestSecurityChecklistFollowsTheSpec compares the checklist with the architecture documents when they are available
// (AEDES_SPEC_DIR, D-08): every subsection of section 4 has rows and every task named exists in the implementation plan.
func TestSecurityChecklistFollowsTheSpec(t *testing.T) {
	dir := os.Getenv("AEDES_SPEC_DIR")
	if dir == "" {
		t.Skip("AEDES_SPEC_DIR is not set: the architecture documents are not part of the repository")
	}
	architecture, err := os.ReadFile(filepath.Join(dir, "01-SYSTEM-ARCHITECTURE.md"))
	if err != nil {
		t.Skipf("01-SYSTEM-ARCHITECTURE.md not readable: %v", err)
	}
	plan, err := os.ReadFile(filepath.Join(dir, "05-IMPLEMENTATION-PLAN.md"))
	if err != nil {
		t.Skipf("05-IMPLEMENTATION-PLAN.md not readable: %v", err)
	}
	data, err := os.ReadFile(filepath.Join(repoRoot(t), checklistRelPath)) // #nosec G304 -- constant path
	if err != nil {
		t.Fatal(err)
	}
	rows, _ := parseChecklist(string(data))

	have := map[string]bool{}
	for _, row := range rows {
		if i := strings.Index(row.ID, "-"); i > 0 {
			have[row.ID[:i]] = true
		}
	}
	var wanted []string
	for _, m := range specSectionPattern.FindAllStringSubmatch(string(architecture), -1) {
		wanted = append(wanted, m[1])
		if !have["S4."+m[1]] {
			t.Errorf("section 4.%s of the architecture document has no row in the checklist", m[1])
		}
	}
	sort.Strings(wanted)
	if len(wanted) != 8 {
		t.Errorf("the architecture document has %d subsections in section 4 (%v): the checklist was written for 8, review it", len(wanted), wanted)
	}

	tasks := map[string]bool{}
	for _, m := range specTaskPattern.FindAllStringSubmatch(string(plan), -1) {
		tasks[m[1]] = true
	}
	for _, row := range rows {
		for _, task := range row.Tasks {
			if !tasks[task] {
				t.Errorf("%s:%d: %s names task %s, which is not in the implementation plan", checklistRelPath, row.Line, row.ID, task)
			}
		}
	}
}

func TestSecurityChecklistParserCatchesBrokenRows(t *testing.T) {
	good := "| S4.1-01 | A sufficiently long requirement text. | `backend/internal/config/types_test.go::TestSecretIsRedactedEverywhere` | P1-T02 | covered |"
	cases := []struct {
		name, row, wantErr string
	}{
		{"missing column", "| S4.1-01 | text that is long enough here | `a::B` | P1-T02 |", "expected 5 columns"},
		{"bad id", strings.Replace(good, "S4.1-01", "S9.1-01", 1), "does not match"},
		{"no reference", strings.Replace(good, "`backend/internal/config/types_test.go::TestSecretIsRedactedEverywhere`", "nothing", 1), "names no verification"},
		{"reference without a name", strings.Replace(good, "::TestSecretIsRedactedEverywhere", "", 1), "not `path::Name`"},
		{"reference outside the repository", strings.Replace(good, "backend/internal", "../backend/internal", 1), "repository-relative"},
		{"untracked spec path", strings.Replace(good, "backend/internal/config/types_test.go", "docs/architecture/01.md", 1), "repository-relative"},
		{"bad task", strings.Replace(good, "P1-T02", "T2", 1), "no task id"},
		{"bad status", strings.Replace(good, "covered", "done", 1), "neither `covered`"},
		{"pending for a foreign task", strings.Replace(good, "covered", "pending P2-T01", 1), "is not one of its tasks"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, problems := parseChecklist(c.row)
			if !anyContains(problems, c.wantErr) {
				t.Errorf("expected a problem containing %q, got %v", c.wantErr, problems)
			}
		})
	}
	if rows, problems := parseChecklist(good); len(problems) != 0 || len(rows) != 1 || !rows[0].Covered {
		t.Errorf("a well-formed row was rejected: %v %v", rows, problems)
	}
	if rows, problems := parseChecklist(strings.Replace(good, "ip|room", "ip\\|room", 1) + "\n" + strings.Replace(good, "S4.1-01", "S4.1-02", 1)); len(problems) != 0 || len(rows) != 2 {
		t.Errorf("two rows expected: %v %v", rows, problems)
	}
}

func TestSecurityChecklistDetectsMissingTests(t *testing.T) {
	root := t.TempDir()
	write := func(rel, content string) {
		t.Helper()
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("a_test.go", "package a\n\n// func TestInComment(t *testing.T) {\nfunc TestReal(t *testing.T) {}\nvar s = \"func TestInString(\"\n")
	write("t.test.ts", "// it('only in a comment')\ndescribe('real suite', () => { it('does a thing', () => {}); });\n")
	write("eslint.config.js", "// 'react/in-comment': 'error'\nrules: {\n  'react/real-rule': 'error',\n}\n")
	write(".github/workflows/release.yml", "# - name: In a comment\njobs:\n  real-job:\n    steps:\n      - name: Real step (details)\n        run: echo 'name: not a step'\n")
	write("lint.yml", "linters:\n  enable:\n    - gosec\n# - commented\n")
	write("rules.tsv", "# 99999\tFAIL\tcomment\n10038\tFAIL\t(csp) reason\n")
	write("turn.conf", "# denied-peer-ip=in-a-comment\nno-multicast-peers\n")
	write("notes.txt", "# mentioned only in a comment\nreal line mentions Thing\n")
	write("guide.md", "# Guide\n\n### Real heading\n\nA bullet that mentions Body text.\n    ### indented, not a heading\n")

	cases := []struct {
		path, name string
		ok         bool
	}{
		{"a_test.go", "TestReal", true},
		{"a_test.go", "TestInComment", false},
		{"a_test.go", "TestInString", false},
		{"a_test.go", "TestRenamedAway", false},
		{"gone_test.go", "TestReal", false},
		{"t.test.ts", "real suite", true},
		{"t.test.ts", "does a thing", true},
		{"t.test.ts", "only in a comment", false},
		{"eslint.config.js", "react/real-rule", true},
		{"eslint.config.js", "react/in-comment", false},
		{".github/workflows/release.yml", "real-job", true},
		{".github/workflows/release.yml", "Real step", true},
		{".github/workflows/release.yml", "In a comment", false},
		{".github/workflows/release.yml", "not a step", false},
		{"lint.yml", "gosec", true},
		{"lint.yml", "commented", false},
		{"rules.tsv", "10038", true},
		{"rules.tsv", "99999", false},
		{"turn.conf", "no-multicast-peers", true},
		{"turn.conf", "denied-peer-ip", false},
		{"notes.txt", "Thing", true},
		{"notes.txt", "mentioned only", false},
		{"guide.md", "Real heading", true},
		{"guide.md", "Guide", true},
		{"guide.md", "Body text", false},
		{"guide.md", "indented, not a heading", false},
		{"guide.md", "Real", false},
	}
	for _, c := range cases {
		if ok, why := refExists(root, checklistRef{c.path, c.name}); ok != c.ok {
			t.Errorf("%s::%s: exists=%v (%s), want %v", c.path, c.name, ok, why, c.ok)
		}
	}
}

// dropCommentLines blanks the lines that start with one of the comment prefixes.
func dropCommentLines(text string, prefixes ...string) string {
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		for _, prefix := range prefixes {
			if strings.HasPrefix(trimmed, prefix) {
				lines[i] = ""
				break
			}
		}
	}
	return strings.Join(lines, "\n")
}

func anyContains(list []string, sub string) bool {
	for _, s := range list {
		if strings.Contains(s, sub) {
			return true
		}
	}
	return false
}

// TestZapRules checks the shape of the ZAP baseline policy (.zap/rules.tsv): zap-baseline.py reads tab-separated
// `<rule id> <action> <note>` rows, and here every row must say why it exists, so that no rule is relaxed without a reason.
func TestZapRules(t *testing.T) {
	data, err := os.ReadFile(filepath.Join(repoRoot(t), ".zap", "rules.tsv")) // #nosec G304 -- constant path
	if err != nil {
		t.Fatalf(".zap/rules.tsv is the policy of the ZAP baseline of the release checklist: %v", err)
	}
	seen := map[string]int{}
	actions := map[string]int{}
	actionOf := map[string]string{}
	for i, line := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(line) == "" || strings.HasPrefix(line, "#") {
			continue
		}
		where := ".zap/rules.tsv:" + strconv.Itoa(i+1)
		fields := strings.Split(line, "\t")
		if len(fields) != 3 {
			t.Errorf("%s: expected `<rule id> TAB <action> TAB <note>`, found %d tab-separated fields", where, len(fields))
			continue
		}
		id, action, note := fields[0], fields[1], fields[2]
		if !regexp.MustCompile(`^\d{4,6}$`).MatchString(id) {
			t.Errorf("%s: %q is not a ZAP rule id", where, id)
		}
		if action != "FAIL" && action != "WARN" && action != "IGNORE" {
			t.Errorf("%s: action %q is not FAIL, WARN or IGNORE", where, action)
		}
		if !strings.HasPrefix(note, "(") || !strings.Contains(note, ") ") || len(note) < 40 {
			t.Errorf("%s: rule %s needs `(<rule name>) <reason>`: a relaxed rule must say why", where, id)
		}
		if first, dup := seen[id]; dup {
			t.Errorf("%s: rule %s already set on line %d", where, id, first)
		}
		seen[id] = i + 1
		actions[action]++
		actionOf[id] = action
	}
	if actions["FAIL"] < 5 {
		t.Errorf("only %d FAIL rules: the security-header contract must stay enforced", actions["FAIL"])
	}
	for _, id := range []string{"10038", "10020", "10021"} {
		if actionOf[id] != "FAIL" {
			t.Errorf("rule %s (CSP header set / clickjacking / nosniff) must be FAIL, it is %q: a regression of the policy must fail the night", id, actionOf[id])
		}
	}
	if actionOf["10055"] == "IGNORE" || actionOf["10055"] == "" {
		t.Errorf("rule 10055 groups every CSP weakness: it may be WARN while style-src keeps 'unsafe-inline', never IGNORE or absent")
	}
	if actionOf["90004"] == "IGNORE" {
		t.Errorf("rule 90004 groups the missing COOP/COEP/CORP headers: it may be WARN, never IGNORE")
	}
}
