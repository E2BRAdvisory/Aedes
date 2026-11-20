package backend_test

// P6-T10: README.md, docs/self-hosting.md and the webhook receiver of docs/examples are documentation that nobody runs on
// every commit. These tests keep them honest against the code:
//   - the receiver verifies what the dispatcher of the server really sends (the receiver is a separate Go module that
//     cannot import the server, so it is built and run as a program);
//   - the known-answer vector of the receiver's own test is the one the server's signer produces;
//   - every AEDES_* variable the documents mention exists, and the YAML snippets load as configuration;
//   - relative links point at files and the public documents never link the untracked architecture folder.

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/webhook"
)

// The vector of docs/examples/webhook-receiver/main_test.go, produced there with openssl.
const (
	p6t10Secret = "0123456789abcdef0123456789abcdef"
	p6t10Old    = "previous-secret-0123456789abcd"
	p6t10T      = int64(1763632800)
	p6t10Body   = `{"event":"join","event_id":"0193a1f2-9e3a-7d4c-9f22-3c4d5e6f7081","api_version":"1","data":{"room_id":"project-alpha","peer_name":"Alice"}}`
	p6t10MAC    = "417c1bcd573733d0091aaa164b995f18ebf4ca5890ed1d2232e624ebe7e1f4c9"
	p6t10OldMAC = "30ec2fcdcd076085722e09386f7c7bc59cf28dcdd831adc365ca6cb0cf940dc4"
)

func p6t10Path(t *testing.T, rel string) string {
	t.Helper()
	return filepath.Join(repoRoot(t), filepath.FromSlash(rel))
}

func p6t10Read(t *testing.T, rel string) string {
	t.Helper()
	b, err := os.ReadFile(p6t10Path(t, rel)) // #nosec G304 -- fixed paths inside the repository
	if err != nil {
		t.Fatalf("%s is tracked but cannot be read: %v", rel, err)
	}
	return string(b)
}

func TestP6T10WebhookVectorMatchesTheServerSigner(t *testing.T) {
	if got := webhook.Sign(config.Secret(p6t10Secret), p6t10T, []byte(p6t10Body)); got != p6t10MAC {
		t.Fatalf("webhook.Sign = %s, want %s: the example receiver would reject the server's deliveries", got, p6t10MAC)
	}
	if got := webhook.Sign(config.Secret(p6t10Old), p6t10T, []byte(p6t10Body)); got != p6t10OldMAC {
		t.Fatalf("webhook.Sign(old) = %s, want %s", got, p6t10OldMAC)
	}
	want := fmt.Sprintf("t=%d,v1=%s,v1=%s", p6t10T, p6t10MAC, p6t10OldMAC)
	if got := webhook.SignatureValue(p6t10T, []byte(p6t10Body), config.Secret(p6t10Secret), config.Secret(p6t10Old)); got != want {
		t.Fatalf("SignatureValue = %q, want %q", got, want)
	}
	// The receiver's own test carries the same vector, so the two cannot drift apart unnoticed.
	rt := p6t10Read(t, "docs/examples/webhook-receiver/main_test.go")
	for _, s := range []string{p6t10Secret, p6t10Old, p6t10MAC, p6t10OldMAC, p6t10Body} {
		if !strings.Contains(rt, s) {
			t.Fatalf("docs/examples/webhook-receiver/main_test.go no longer carries %q", s)
		}
	}
}

// p6t10BuildReceiver builds the example once (the caller keeps the binary for all its subtests). It uses the go command
// of the toolchain that runs the tests, not whatever "go" comes first on PATH.
func p6t10BuildReceiver(t *testing.T) string {
	t.Helper()
	goBin := filepath.Join(runtime.GOROOT(), "bin", "go") //nolint:staticcheck // the toolchain of this very test run
	if _, err := os.Stat(goBin); err != nil {
		t.Skipf("the go command of this toolchain is not at %s: the receiver cannot be built", goBin)
	}
	bin := filepath.Join(t.TempDir(), "webhook-receiver")
	build := exec.Command(goBin, "-C", p6t10Path(t, "docs/examples/webhook-receiver"), "build", "-o", bin, ".") // #nosec G204 -- fixed arguments
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("building the example receiver: %v\n%s", err, out)
	}
	return bin
}

// p6t10Receiver runs the built example on a port the kernel chooses (LISTEN_ADDR=127.0.0.1:0) and learns the address from
// its "listening" log line, so there is no window in which another process could take the port. Its log lines arrive on
// the returned channel.
func p6t10Receiver(t *testing.T, bin, secret string) (url string, lines <-chan string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(ctx, bin) // #nosec G204 -- the binary built above
	cmd.Env = append(os.Environ(), "WEBHOOK_SECRET="+secret, "LISTEN_ADDR=127.0.0.1:0")
	stderr, err := cmd.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	ch := make(chan string, 64)
	done := make(chan struct{})
	go func() {
		defer close(done)
		sc := bufio.NewScanner(stderr)
		for sc.Scan() {
			select {
			case ch <- sc.Text():
			default: // nobody is reading: drop, the test only looks for a few lines
			}
		}
	}()
	t.Cleanup(func() {
		cancel()
		_ = cmd.Wait()
		<-done
	})

	deadline := time.After(20 * time.Second)
	for {
		select {
		case l := <-ch:
			var rec struct {
				Msg  string `json:"msg"`
				Addr string `json:"addr"`
			}
			if json.Unmarshal([]byte(l), &rec) == nil && strings.Contains(rec.Msg, "listening") && rec.Addr != "" {
				return "http://" + rec.Addr + "/aedes", ch
			}
		case <-deadline:
			t.Fatal("the receiver did not report that it is listening")
		}
	}
}

func p6t10WaitLine(t *testing.T, lines <-chan string, substr string) string {
	t.Helper()
	deadline := time.After(20 * time.Second)
	for {
		select {
		case l := <-lines:
			if strings.Contains(l, substr) {
				return l
			}
		case <-deadline:
			t.Fatalf("no receiver log line containing %q", substr)
		}
	}
}

// The deliveries of the real dispatcher (signature header, raw body, timestamp) are accepted by the example receiver
// when the secrets agree, and refused when they do not.
func TestP6T10ReceiverVerifiesRealDispatcherDeliveries(t *testing.T) {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	good := "wh-" + hex.EncodeToString(raw)

	bin := p6t10BuildReceiver(t)
	tests := []struct {
		name       string
		signWith   string
		wantLine   string
		forbidLine string
	}{
		{"same secret: accepted and logged", good, `"msg":"webhook event"`, `delivery refused`},
		{"another secret: refused with 401, never logged as an event", good + "-other", `delivery refused`, `"msg":"webhook event"`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			url, lines := p6t10Receiver(t, bin, good)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			d, err := webhook.New(ctx, webhook.Config{
				URL: url, Secrets: []config.Secret{config.Secret(tt.signWith)}, Events: []string{webhook.EventJoin},
				AllowPrivate: true, // the receiver is on the loopback
			})
			if err != nil {
				t.Fatalf("webhook.New: %v", err)
			}
			defer d.Close()
			ok := d.Emit(webhook.JoinData{
				Timestamp: webhook.FormatTime(time.Now()), RoomID: "project-alpha", Channel: "project-alpha",
				PeerID: "p1", PeerName: "Alice", PeerRole: "presenter",
			})
			if !ok {
				t.Fatal("Emit refused the event")
			}
			fctx, fcancel := context.WithTimeout(ctx, 20*time.Second)
			defer fcancel()
			if err := d.Flush(fctx); err != nil {
				t.Fatalf("Flush: %v (the delivery did not finish)", err)
			}
			line := p6t10WaitLine(t, lines, tt.wantLine)
			if strings.Contains(tt.wantLine, "webhook event") && !strings.Contains(line, `"room_id":"project-alpha"`) {
				t.Fatalf("event logged without its room: %s", line)
			}
			// Everything logged by now was read in order: none of it may be of the other kind.
		drain:
			for {
				select {
				case l := <-lines:
					if strings.Contains(l, tt.forbidLine) {
						t.Fatalf("unexpected receiver log line: %s", l)
					}
				default:
					break drain
				}
			}
		})
	}
}

var p6t10EnvRe = regexp.MustCompile(`\bAEDES_[A-Z0-9_]+\b`)

// p6t10Docs are the public documents that this task owns.
var p6t10Docs = []string{"README.md", "docs/self-hosting.md", "docs/release-checklist.md", "CHANGELOG.md"}

// Every AEDES_* name in the documents is a configuration variable (as the loader sees it), a variable of the compose
// environment file, or one of the few non-key variables.
func TestP6T10DocumentedEnvironmentVariablesExist(t *testing.T) {
	compose := map[string]bool{}
	for _, line := range strings.Split(p6t10Read(t, "docker/.env.example"), "\n") {
		if k, _, ok := strings.Cut(line, "="); ok && strings.HasPrefix(k, "AEDES_") {
			compose[strings.TrimSpace(k)] = true
		}
	}
	nonKey := map[string]bool{
		"AEDES_CONFIG": true, "AEDES_COMPAT_MIROTALK_ENV": true, "AEDES_WEB_DEV_DIR": true,
		// read by the integration test of internal/turn (tag integration), not by the server
		"AEDES_TEST_TURN_ADDR": true, "AEDES_TEST_TURN_SECRET": true,
	}

	seen := map[string][]string{}
	for _, doc := range p6t10Docs {
		path := p6t10Path(t, doc)
		if _, err := os.Stat(path); err != nil {
			continue // a document of this task that is not written yet is reported by its own test
		}
		for _, name := range p6t10EnvRe.FindAllString(p6t10Read(t, doc), -1) {
			seen[name] = append(seen[name], doc)
		}
	}
	if len(seen) == 0 {
		t.Fatal("no AEDES_* variable found in the documents: the scan is broken")
	}
	names := make([]string, 0, len(seen))
	for n := range seen {
		names = append(names, n)
	}
	sort.Strings(names)

	empty := filepath.Join(t.TempDir(), "empty.yaml")
	if err := os.WriteFile(empty, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		if compose[name] || nonKey[name] {
			continue
		}
		base, isFile := strings.CutSuffix(name, "_FILE")
		probe := name
		if isFile {
			probe = base // NAME_FILE is the file form of the secret NAME: the loader knows it when NAME is a secret key
		}
		env := []string{probe + "=x"}
		if isFile {
			env = []string{name + "=" + empty}
		}
		_, warns, _ := config.Load(empty, env) // an invalid value is an error: only "unknown" matters here
		for _, w := range warns {
			if strings.Contains(w.Msg, "unknown environment variable") {
				t.Errorf("%s (%s): not a configuration variable: %s", name, strings.Join(seen[name], ", "), w)
			}
		}
	}
}

var p6t10FenceRe = regexp.MustCompile("(?s)```yaml\n(.*?)```")

// The configuration snippets of the guide are valid configuration: known keys, valid values.
func TestP6T10GuideConfigSnippetsLoad(t *testing.T) {
	doc := p6t10Read(t, "docs/self-hosting.md")
	env := []string{
		"AEDES_AUTH_SECRET=" + p6t02RandomHex(t),
		"AEDES_TURN_SECRET=" + p6t02RandomHex(t),
		"AEDES_WEBHOOK_SECRET=" + p6t02RandomHex(t),
	}
	n := 0
	for _, m := range p6t10FenceRe.FindAllStringSubmatch(doc, -1) {
		body := m[1]
		if !strings.HasPrefix(body, "webhook:") && !strings.HasPrefix(body, "turn:") && !strings.HasPrefix(body, "server:") {
			continue // the compose override and other non-config YAML are checked by `docker compose config`
		}
		n++
		path := filepath.Join(t.TempDir(), "config.yaml")
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, warns, err := config.Load(path, env); err != nil {
			t.Errorf("snippet does not load: %v\n%s", err, body)
		} else {
			for _, w := range warns {
				if strings.Contains(w.Msg, "unknown") {
					t.Errorf("snippet: %s\n%s", w, body)
				}
			}
		}
	}
	if n == 0 {
		t.Fatal("no configuration snippet found in docs/self-hosting.md: the scan is broken")
	}
}

var p6t10LinkRe = regexp.MustCompile(`\]\(([^)\s]+)\)`)

// Relative links resolve to files (deploy/kubernetes included: it belongs to P6-T09, so this fails on a branch without it),
// and the public documents never point at docs/architecture (untracked, D-08).
func TestP6T10DocumentLinks(t *testing.T) {
	for _, doc := range p6t10Docs {
		path := p6t10Path(t, doc)
		if _, err := os.Stat(path); err != nil {
			t.Errorf("%s is missing", doc)
			continue
		}
		text := p6t10Read(t, doc)
		if strings.Contains(text, "docs/architecture") || strings.Contains(text, "05-IMPLEMENTATION-PLAN") {
			t.Errorf("%s mentions the untracked architecture folder", doc)
		}
		for _, m := range p6t10LinkRe.FindAllStringSubmatch(text, -1) {
			target := m[1]
			if strings.Contains(target, "://") || strings.HasPrefix(target, "mailto:") || strings.HasPrefix(target, "#") {
				continue
			}
			target, _, _ = strings.Cut(target, "#")
			resolved := filepath.Join(filepath.Dir(path), filepath.FromSlash(target))
			if _, err := os.Stat(resolved); err != nil {
				t.Errorf("%s links to %q, which does not exist", doc, m[1])
			}
		}
	}
}

// The documented shell snippets never carry a real-looking secret: placeholders only.
func TestP6T10DocumentsCarryNoSecrets(t *testing.T) {
	secretish := regexp.MustCompile(`(?i)(secret|token|password|api[_-]?key)\s*[:=]\s*["']?([A-Za-z0-9+/_-]{32,})`)
	for _, doc := range p6t10Docs {
		path := p6t10Path(t, doc)
		if _, err := os.Stat(path); err != nil {
			continue
		}
		for _, m := range secretish.FindAllStringSubmatch(p6t10Read(t, doc), -1) {
			t.Errorf("%s: %q looks like a real secret value", doc, m[0])
		}
	}
}

var p6t10ChangelogHeadRe = regexp.MustCompile(`(?m)^## \[(\d+\.\d+\.\d+)\] - (Unreleased|\d{4}-\d{2}-\d{2})$`)

// LICENSE is the MIT text with the project's copyright line; CHANGELOG.md has one dated entry per released tag and the
// newest entry first.
func TestP6T10LicenseAndChangelog(t *testing.T) {
	lic := p6t10Read(t, "LICENSE")
	for _, want := range []string{"MIT License", "Copyright (c) 2026 E2BR Advisory", "Permission is hereby granted, free of charge", `THE SOFTWARE IS PROVIDED "AS IS"`} {
		if !strings.Contains(lic, want) {
			t.Errorf("LICENSE does not contain %q", want)
		}
	}
	heads := p6t10ChangelogHeadRe.FindAllStringSubmatch(p6t10Read(t, "CHANGELOG.md"), -1)
	if len(heads) == 0 {
		t.Fatal("CHANGELOG.md has no version heading of the form ## [x.y.z] - date")
	}
	have := map[string]bool{}
	for _, h := range heads {
		have[h[1]] = true
	}
	for minor := 0; minor <= 9; minor++ {
		if v := fmt.Sprintf("1.%d.0", minor); !have[v] {
			t.Errorf("CHANGELOG.md has no entry for %s", v)
		}
	}
	// Newest first: versions strictly descend.
	key := func(v string) (n [3]int) {
		_, _ = fmt.Sscanf(v, "%d.%d.%d", &n[0], &n[1], &n[2])
		return n
	}
	for i := 1; i < len(heads); i++ {
		a, b := key(heads[i-1][1]), key(heads[i][1])
		if a[0] < b[0] || a[0] == b[0] && (a[1] < b[1] || a[1] == b[1] && a[2] <= b[2]) {
			t.Errorf("CHANGELOG.md: %s must come before %s", heads[i-1][1], heads[i][1])
		}
	}
}
