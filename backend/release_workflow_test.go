package backend_test

// The release pipeline of this repository is one workflow, .github/workflows/release.yml, and nothing else: there is no CI, every
// test and verification is run by hand before a tag (docs/release-checklist.md) and the workflow only builds and publishes. These
// tests keep that shape, because nothing else would notice a workflow that grew a trigger, a permission, a secret or an
// unpinned action:
//
//   - TestReleaseWorkflowIsTheOnlyWorkflow: .github/workflows holds release.yml alone (the supporting files of the former CI
//     live in scripts/release/ now);
//   - TestReleaseWorkflowTriggers: tag pushes in the format of the repository's tags, plus workflow_dispatch, no branch push,
//     pull request or schedule; a run per tag, never cancelled;
//   - TestReleaseWorkflowPermissionsAndSecrets: read-only at the top, only contents and packages ever written, and no secret
//     other than GITHUB_TOKEN;
//   - TestReleaseWorkflowPinsActions: every `uses:` is a full commit SHA with the version in a comment;
//   - TestReleaseWorkflowBuildsAndPublishesOnly: no test step, the matrix of binaries, the two-architecture image pushed to GHCR
//     with the version and commit build arguments only after the binaries, the checksums and the GitHub Release behind the image
//     and the binaries, the `latest` tag moved last and only for the highest stable version, the tag commit checked against
//     origin/main, and the release notes taken from the changelog first; the Helm chart packaged with the tag as its version
//     and pushed to GHCR under charts/ only after the image, and attached to the release;
//   - TestExtractNotes*: the script that turns a CHANGELOG.md section into the release notes (the first step of the workflow);
//   - TestReleaseDocsReferenceExistingScripts: every scripts/release/ file that the checklist or the workflow names exists.

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

const releaseWorkflowRel = ".github/workflows/release.yml"

func relRead(t *testing.T, rel string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(repoRoot(t), filepath.FromSlash(rel))) // #nosec G304 -- path under the repository, fixed by the callers
	if err != nil {
		t.Fatalf("%s: %v", rel, err)
	}
	return string(data)
}

// relWorkflow parses the workflow; the `on` key is a YAML 1.1 boolean in some parsers, so it is read through a generic map.
func relWorkflow(t *testing.T) (doc map[string]any, text string) {
	t.Helper()
	text = relRead(t, releaseWorkflowRel)
	if err := yaml.Unmarshal([]byte(text), &doc); err != nil {
		t.Fatalf("%s is not valid YAML: %v", releaseWorkflowRel, err)
	}
	return doc, text
}

func relMap(t *testing.T, v any, what string) map[string]any {
	t.Helper()
	m, ok := v.(map[string]any)
	if !ok {
		t.Fatalf("%s: expected a mapping, found %T", what, v)
	}
	return m
}

// relCode returns the text without comment lines, so that a word in a comment is not taken for a command.
func relCode(text string) string {
	var b strings.Builder
	for _, line := range strings.Split(text, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "#") {
			continue
		}
		b.WriteString(line)
		b.WriteByte('\n')
	}
	return b.String()
}

func TestReleaseWorkflowIsTheOnlyWorkflow(t *testing.T) {
	entries, err := os.ReadDir(filepath.Join(repoRoot(t), ".github", "workflows"))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	if len(names) != 1 || names[0] != "release.yml" {
		t.Errorf(".github/workflows holds %v, want only release.yml: tests and checks are run by hand (docs/release-checklist.md); "+
			"supporting files belong in scripts/release/", names)
	}
}

func TestReleaseWorkflowTriggers(t *testing.T) {
	doc, _ := relWorkflow(t)
	on := relMap(t, doc["on"], "on")
	keys := make([]string, 0, len(on))
	for k := range on {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if strings.Join(keys, ",") != "push,workflow_dispatch" {
		t.Errorf("triggers = %v, want exactly push (tags) and workflow_dispatch", keys)
	}
	push := relMap(t, on["push"], "on.push")
	if _, has := push["branches"]; has {
		t.Error("on.push.branches is set: a release is published from a tag, never from a branch push")
	}
	tags, _ := push["tags"].([]any)
	if len(tags) == 0 {
		t.Fatal("on.push.tags is empty")
	}
	// the tags of the repository are plain MAJOR.MINOR.PATCH (no v prefix): the patterns must accept those and refuse a prefixed tag
	for _, want := range []string{"1.19.0", "1.19.0-rc.1"} {
		if !relTagMatches(tags, want) {
			t.Errorf("no tag pattern of the workflow matches %q: %v", want, tags)
		}
	}
	for _, refuse := range []string{"v1.19.0", "1.19", "latest", "release/1.19.0"} {
		if relTagMatches(tags, refuse) {
			t.Errorf("a tag pattern of the workflow matches %q: %v", refuse, tags)
		}
	}
	dispatch := relMap(t, on["workflow_dispatch"], "on.workflow_dispatch")
	inputs := relMap(t, dispatch["inputs"], "on.workflow_dispatch.inputs")
	tag := relMap(t, inputs["tag"], "the tag input")
	if tag["required"] != true {
		t.Error("the workflow_dispatch input `tag` must be required: the run republishes an existing tag, never the branch head")
	}
	conc := relMap(t, doc["concurrency"], "concurrency")
	if g, _ := conc["group"].(string); !strings.Contains(g, "inputs.tag") || !strings.Contains(g, "github.ref_name") {
		t.Errorf("concurrency.group = %q: one run per tag (inputs.tag or github.ref_name)", g)
	}
	if conc["cancel-in-progress"] != false {
		t.Error("concurrency.cancel-in-progress must be false: a half-published release is worse than a queued run")
	}
}

// relTagMatches evaluates the GitHub filter patterns used by the workflow on a tag name: `*` matches anything but a slash, `+` is
// one or more of the previous character or class, `[...]` is a class and every other character is itself.
func relTagMatches(patterns []any, tag string) bool {
	for _, p := range patterns {
		pat, _ := p.(string)
		var re strings.Builder
		re.WriteString("^")
		for i := 0; i < len(pat); i++ {
			switch c := pat[i]; c {
			case '*':
				re.WriteString("[^/]*")
			case '+':
				re.WriteString("+")
			case '[':
				j := strings.IndexByte(pat[i:], ']')
				re.WriteString(pat[i : i+j+1])
				i += j
			default:
				re.WriteString(regexp.QuoteMeta(string(c)))
			}
		}
		re.WriteString("$")
		if regexp.MustCompile(re.String()).MatchString(tag) {
			return true
		}
	}
	return false
}

func TestReleaseWorkflowPermissionsAndSecrets(t *testing.T) {
	doc, text := relWorkflow(t)
	top := relMap(t, doc["permissions"], "permissions")
	if len(top) != 1 || top["contents"] != "read" {
		t.Errorf("top-level permissions = %v, want only contents: read (jobs widen what they need)", top)
	}
	written := map[string]bool{}
	for name, j := range relMap(t, doc["jobs"], "jobs") {
		job := relMap(t, j, "job "+name)
		perms, has := job["permissions"]
		if !has {
			continue
		}
		for scope, level := range relMap(t, perms, "permissions of "+name) {
			switch {
			case level == "write" && (scope == "contents" || scope == "packages"):
				written[scope] = true
			case level == "read":
			default:
				t.Errorf("job %s: permission %s: %v is not one of contents/packages write or a read", name, scope, level)
			}
		}
	}
	if !written["contents"] || !written["packages"] {
		t.Errorf("writes = %v: the release job needs contents: write and the image job packages: write", written)
	}
	for _, m := range regexp.MustCompile(`secrets\.([A-Za-z0-9_]+)`).FindAllStringSubmatch(relCode(text), -1) {
		if m[1] != "GITHUB_TOKEN" {
			t.Errorf("the workflow reads secrets.%s: no secret other than the implicit GITHUB_TOKEN is allowed", m[1])
		}
	}
	if strings.Contains(relCode(text), "secrets: inherit") {
		t.Error("secrets: inherit is not allowed")
	}
}

var (
	relUsesRe   = regexp.MustCompile(`(?m)^\s*(?:-\s+)?uses:\s*(\S+)(.*)$`)
	relPinnedRe = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+@[0-9a-f]{40}$`)
)

func TestReleaseWorkflowPinsActions(t *testing.T) {
	_, text := relWorkflow(t)
	uses := relUsesRe.FindAllStringSubmatch(relCode(text), -1)
	if len(uses) == 0 {
		t.Fatal("no `uses:` found: the scan is broken")
	}
	for _, m := range uses {
		if !relPinnedRe.MatchString(m[1]) {
			t.Errorf("uses: %s is not pinned by a full commit SHA", m[1])
		}
		if !regexp.MustCompile(`^\s*#\s*v\d+(\.\d+)*\s*$`).MatchString(m[2]) {
			t.Errorf("uses: %s has no version comment (# vX.Y.Z), found %q", m[1], m[2])
		}
	}
}

func TestReleaseWorkflowBuildsAndPublishesOnly(t *testing.T) {
	doc, text := relWorkflow(t)
	code := relCode(text)
	for _, banned := range []string{"go test", "go vet", "yarn test", "yarn lint", "yarn typecheck", "playwright", "vitest", "golangci-lint", "govulncheck", "gosec", "npm audit", "gofmt"} {
		if strings.Contains(code, banned) {
			t.Errorf("the workflow runs %q: tests and verifications are done by hand before the tag, the workflow only builds and publishes", banned)
		}
	}
	jobs := relMap(t, doc["jobs"], "jobs")
	for _, name := range []string{"prepare", "frontend", "binaries", "image", "chart", "release"} {
		if _, ok := jobs[name]; !ok {
			t.Errorf("job %q is missing", name)
		}
	}
	for _, want := range []string{
		"scripts/release/extract-notes.sh",      // the notes come from the changelog, and a missing section stops the run
		"--no-copy",                             // the same bundle build as the Dockerfile
		"linux, darwin, windows",                // the binaries
		"goarch: [amd64, arm64]",                // both architectures
		"platforms: linux/amd64,linux/arm64",    // the image
		"file: docker/Dockerfile",               //
		"registry: ghcr.io",                     //
		"VERSION=",                              // build arguments of the Dockerfile
		"COMMIT=",                               //
		"sha256sum --check --strict SHA256SUMS", // the checksums are verified before they are published
		"gh release create",                     // the release
		"--verify-tag",                          // never creates a tag
		"git merge-base --is-ancestor",          // the tag commit must be reachable from origin/main
		"--short=7",                             // the commit stamped in the binaries and in the image
		"sort -V",                               // latest only for the highest stable version
		"docker buildx imagetools create",       // latest is a registry-side tag of the pushed image
		"helm package deploy/helm",              // the chart of the repository ...
		`--version "$TAG" --app-version "$TAG"`, // ... with the version of the release, so image.tag defaults to its image
		"helm push",                             // pushed as an OCI artifact
		"/charts\"",                             // under charts/: ghcr.io/<owner>/aedes is the image
		"-eq 7",                                 // six archives and the chart package in the release
	} {
		if !strings.Contains(strings.ReplaceAll(code, "[linux, darwin, windows]", "linux, darwin, windows"), want) {
			t.Errorf("the workflow lacks %q", want)
		}
	}
	// the release is published only after the binaries AND the image exist; nothing is built before the notes are known
	rel := relMap(t, jobs["release"], "job release")
	if needs := relNeeds(rel["needs"]); !needs["prepare"] || !needs["binaries"] || !needs["image"] || !needs["chart"] {
		t.Errorf("release needs %v, want prepare, binaries, image and chart", needs)
	}
	for _, name := range []string{"frontend", "binaries", "image", "chart"} {
		if needs := relNeeds(relMap(t, jobs[name], "job "+name)["needs"]); !needs["prepare"] {
			t.Errorf("job %s does not wait for prepare (the changelog section is checked there)", name)
		}
	}
	// nothing is pushed to the registry for a tag whose binaries do not build
	if needs := relNeeds(relMap(t, jobs["image"], "job image")["needs"]); !needs["binaries"] {
		t.Error("the image job does not wait for the binaries")
	}
	// a chart is never published before the image it installs
	if needs := relNeeds(relMap(t, jobs["chart"], "job chart")["needs"]); !needs["image"] {
		t.Error("the chart job does not wait for the image")
	}
	// `latest` moves last (after the release exists) and only when prepare says the tag is the highest stable version
	latest := relMap(t, jobs["latest"], "job latest")
	if needs := relNeeds(latest["needs"]); !needs["image"] || !needs["release"] || !needs["prepare"] {
		t.Errorf("latest needs %v, want prepare, image and release", needs)
	}
	if cond, _ := latest["if"].(string); !strings.Contains(cond, "needs.prepare.outputs.latest == 'true'") {
		t.Errorf("latest runs under %q, want needs.prepare.outputs.latest == 'true'", cond)
	}
	push := relPushStep(t, relMap(t, jobs["image"], "job image"))
	if tags, _ := push["tags"].(string); strings.Contains(tags, "latest") || !strings.Contains(tags, "needs.prepare.outputs.tag") {
		t.Errorf("the image job pushes tags %q: only the version tag, latest is the job after the release", tags)
	}
	// the matrix covers the three operating systems the binaries are published for
	bin := relMap(t, jobs["binaries"], "job binaries")
	matrix := relMap(t, relMap(t, bin["strategy"], "binaries.strategy")["matrix"], "binaries matrix")
	goos, _ := matrix["goos"].([]any)
	got := make([]string, 0, len(goos))
	for _, g := range goos {
		got = append(got, g.(string))
	}
	sort.Strings(got)
	if strings.Join(got, ",") != "darwin,linux,windows" {
		t.Errorf("binaries goos = %v, want linux, darwin and windows", got)
	}
}

// relPushStep returns the `with` of the docker/build-push-action step of a job.
func relPushStep(t *testing.T, job map[string]any) map[string]any {
	t.Helper()
	steps, _ := job["steps"].([]any)
	for _, s := range steps {
		step, _ := s.(map[string]any)
		if uses, _ := step["uses"].(string); strings.HasPrefix(uses, "docker/build-push-action@") {
			return relMap(t, step["with"], "with of the push step")
		}
	}
	t.Fatal("the image job has no docker/build-push-action step")
	return nil
}

func relNeeds(v any) map[string]bool {
	out := map[string]bool{}
	switch n := v.(type) {
	case string:
		out[n] = true
	case []any:
		for _, x := range n {
			if s, ok := x.(string); ok {
				out[s] = true
			}
		}
	}
	return out
}

// ---- the release notes script ----

const relChangelog = `# Changelog

Intro text.

## [1.3.0] - 2026-12-03

Summary of 1.3.0.

### Added
- First item.

FENCEsh
## not a heading, it is inside a fence
FENCE

### Upgrade note
Last paragraph.

## [1.2.0] - 2026-12-01

### Fixed
- Old thing.

## [1.1.0] - Unreleased

- Not released.

## [1.0.0] - 2026-11-17

## [0.9.0] - 2026-11-01

### Added
- Oldest.
`

func relExtract(t *testing.T, changelog, version string) (stdout string, code int) {
	t.Helper()
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("no sh on this machine")
	}
	file := filepath.Join(t.TempDir(), "CHANGELOG.md")
	if err := os.WriteFile(file, []byte(changelog), 0o600); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(repoRoot(t), "scripts", "release", "extract-notes.sh")
	cmd := exec.Command(sh, script, version, file) // #nosec G204 -- fixed script of the repository, arguments from the test table
	out, err := cmd.Output()
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			return string(out), ee.ExitCode()
		}
		t.Fatal(err)
	}
	return string(out), 0
}

func TestExtractNotes(t *testing.T) {
	cases := []struct {
		name, version string
		code          int
		contains      []string
		excludes      []string
	}{
		{"first section stops at the next heading, fences respected", "1.3.0", 0,
			[]string{"Summary of 1.3.0.", "- First item.", "## not a heading, it is inside a fence", "Last paragraph."},
			[]string{"[1.3.0]", "Old thing.", "Intro text."}},
		{"a middle section", "1.2.0", 0, []string{"### Fixed", "- Old thing."}, []string{"Last paragraph.", "Not released."}},
		{"the last section runs to the end of the file", "0.9.0", 0, []string{"- Oldest."}, []string{"Old thing."}},
		{"a version that is a prefix of another is not confused", "1.3", 3, nil, nil},
		{"no section for the version", "9.9.9", 3, nil, nil},
		{"a heading without a date", "1.1.0", 2, nil, nil},
		{"an empty section", "1.0.0", 4, nil, nil},
		{"not a version", "v1.3.0/../x", 2, nil, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			out, code := relExtract(t, strings.ReplaceAll(relChangelog, "FENCE", "```"), tc.version)
			if code != tc.code {
				t.Fatalf("exit status %d, want %d (stdout %q)", code, tc.code, out)
			}
			if code != 0 && out != "" {
				t.Errorf("a failure printed notes: %q", out)
			}
			for _, s := range tc.contains {
				if !strings.Contains(out, s) {
					t.Errorf("notes lack %q:\n%s", s, out)
				}
			}
			for _, s := range tc.excludes {
				if strings.Contains(out, s) {
					t.Errorf("notes contain %q:\n%s", s, out)
				}
			}
			if code == 0 && (strings.HasPrefix(out, "\n") || strings.HasSuffix(out, "\n\n")) {
				t.Errorf("notes are not trimmed: %q", out)
			}
		})
	}
}

// The newest section of the real CHANGELOG.md is the one a release would publish: the script must accept the format in use.
func TestExtractNotesOnTheRealChangelog(t *testing.T) {
	changelog := relRead(t, "CHANGELOG.md")
	m := regexp.MustCompile(`(?m)^## \[(\d+\.\d+\.\d+)\] - (\d{4}-\d{2}-\d{2})$`).FindStringSubmatch(changelog)
	if m == nil {
		t.Fatal("CHANGELOG.md has no dated version heading")
	}
	out, code := relExtract(t, changelog, m[1])
	if code != 0 || strings.TrimSpace(out) == "" {
		t.Fatalf("the notes of %s: exit status %d, output %q", m[1], code, out)
	}
	if strings.Contains(out, "## ["+m[1]+"]") {
		t.Errorf("the notes of %s repeat their own heading", m[1])
	}
}

// ---- documents that name the scripts ----

var relScriptRe = regexp.MustCompile(`scripts/release/[A-Za-z0-9._-]+`)

func TestReleaseDocsReferenceExistingScripts(t *testing.T) {
	for _, doc := range []string{"docs/release-checklist.md", "docs/security-checklist.md", releaseWorkflowRel} {
		names := relScriptRe.FindAllString(relRead(t, doc), -1)
		if doc == "docs/release-checklist.md" && len(names) == 0 {
			t.Errorf("%s names no script of scripts/release/: the manual checks lost their commands", doc)
		}
		for _, name := range names {
			if _, err := os.Stat(filepath.Join(repoRoot(t), filepath.FromSlash(name))); err != nil {
				t.Errorf("%s names %s, which does not exist", doc, name)
			}
		}
	}
	for _, gone := range []string{".github/workflows/ci.yml", ".github/workflows/nightly.yml", ".github/workflows/quarantine.txt", ".github/workflows/audit-exceptions.txt", ".github/workflows/license-exceptions.txt"} {
		for _, doc := range []string{"docs/release-checklist.md", "docs/security-checklist.md", "docker/Dockerfile", "frontend/tests/e2e/coturn.sh", ".zap/rules.tsv"} {
			if strings.Contains(relRead(t, doc), gone) {
				t.Errorf("%s still mentions %s, which no longer exists", doc, gone)
			}
		}
	}
}
