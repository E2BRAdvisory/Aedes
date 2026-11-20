package backend_test

// P6-T02: docker/docker-compose.yml, docker/coturn/turnserver.conf, docker/.env.example and docker/litellm/config.yaml are
// deployment files nobody runs in CI on every commit; these tests keep their security properties from drifting (pinned
// images, no committed secret, hardened coturn, optional profiles that do not gate the server) and run the entrypoint
// script of coturn without Docker. The behaviour against a real coturn is TestCoturnAllocation (internal/turn, tag
// integration).

import (
	"crypto/rand"
	"encoding/hex"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

// p6t02RandomHex is what `openssl rand -hex 32` prints; the loader refuses patterns and placeholders.
func p6t02RandomHex(t *testing.T) string {
	t.Helper()
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b)
}

func p6t02Read(t *testing.T, rel string) string {
	t.Helper()
	path := filepath.Join(repoRoot(t), filepath.FromSlash(rel))
	b, err := os.ReadFile(path) // #nosec G304 -- fixed relative paths inside the repository
	if err != nil {
		t.Fatalf("%s is tracked in the repository but cannot be read: %v", rel, err)
	}
	return string(b)
}

func p6t02YAML(t *testing.T, rel string) map[string]any {
	t.Helper()
	var doc map[string]any
	if err := yaml.Unmarshal([]byte(p6t02Read(t, rel)), &doc); err != nil {
		t.Fatalf("%s: %v", rel, err)
	}
	return doc
}

func p6t02Map(t *testing.T, v any, what string) map[string]any {
	t.Helper()
	m, ok := v.(map[string]any)
	if !ok {
		t.Fatalf("%s: want a mapping, got %T", what, v)
	}
	return m
}

func p6t02Strings(v any) []string {
	var out []string
	if l, ok := v.([]any); ok {
		for _, e := range l {
			if s, ok := e.(string); ok {
				out = append(out, s)
			}
		}
	}
	return out
}

func p6t02Services(t *testing.T) map[string]map[string]any {
	t.Helper()
	svcs := p6t02Map(t, p6t02YAML(t, "docker/docker-compose.yml")["services"], "services")
	out := map[string]map[string]any{}
	for name, v := range svcs {
		out[name] = p6t02Map(t, v, "service "+name)
	}
	return out
}

var (
	p6t02PinnedImage = regexp.MustCompile(`^[a-z0-9./_-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$`)
	p6t02SecretName  = regexp.MustCompile(`(?i)(SECRET|KEY|PASSWORD|TOKEN)`)
	p6t02EnvRef      = regexp.MustCompile(`^\$\{[A-Z][A-Z0-9_]*:-[^}]*\}$`)
	p6t02VarRef      = regexp.MustCompile(`\$\{([A-Z][A-Z0-9_]*)`)
)

func TestP6T02ComposeServicesAndProfiles(t *testing.T) {
	svcs := p6t02Services(t)
	profiles := map[string]string{"ollama": "ollama", "litellm": "litellm", "speaches": "speaches", "mailpit": "mailpit"}
	var names []string
	for n := range svcs {
		names = append(names, n)
	}
	sort.Strings(names)
	if got, want := strings.Join(names, ","), "aedes,coturn,litellm,mailpit,ollama,speaches"; got != want {
		t.Fatalf("services = %s, want %s", got, want)
	}
	for name, svc := range svcs {
		want, optional := profiles[name]
		got := p6t02Strings(svc["profiles"])
		switch {
		case optional && (len(got) != 1 || got[0] != want):
			t.Errorf("%s: profiles = %v, want [%s]", name, got, want)
		case !optional && len(got) != 0:
			t.Errorf("%s is part of the default stack and must not be in a profile: %v", name, got)
		}
		if _, ok := svc["healthcheck"]; !ok {
			t.Errorf("%s has no healthcheck", name)
		}
		if svc["privileged"] == true {
			t.Errorf("%s is privileged", name)
		}
		for _, v := range p6t02Strings(svc["volumes"]) {
			if strings.Contains(v, "docker.sock") {
				t.Errorf("%s mounts the Docker socket", name)
			}
		}
		if name != "aedes" {
			image, _ := svc["image"].(string)
			if !p6t02PinnedImage.MatchString(image) || strings.Contains(image, ":latest") {
				t.Errorf("%s: image %q must carry a version tag and a digest", name, image)
			}
		}
	}
	// Aedes boots without any of the optional services: nothing in the default stack waits for them.
	for _, dep := range p6t02DependsOn(svcs["aedes"]["depends_on"]) {
		if _, optional := profiles[dep]; optional {
			t.Errorf("aedes depends on the optional service %s", dep)
		}
	}
}

func p6t02DependsOn(v any) []string {
	switch d := v.(type) {
	case []any:
		return p6t02Strings(d)
	case map[string]any:
		var out []string
		for k := range d {
			out = append(out, k)
		}
		return out
	}
	return nil
}

func TestP6T02ComposeAedesIsLockedDown(t *testing.T) {
	a := p6t02Services(t)["aedes"]
	if image, _ := a["image"].(string); !strings.HasPrefix(image, "aedes:") {
		t.Errorf("image = %q: the stack runs the image built from docker/Dockerfile", image)
	}
	if a["read_only"] != true {
		t.Error("the aedes root filesystem must be read-only")
	}
	if u, _ := a["user"].(string); u == "" || u == "0" || strings.HasPrefix(u, "0:") || u == "root" {
		t.Errorf("user = %q, must be a non-root user", u)
	}
	if !strings.Contains(strings.Join(p6t02Strings(a["cap_drop"]), ","), "ALL") {
		t.Error("aedes must drop every capability")
	}
	if !strings.Contains(strings.Join(p6t02Strings(a["security_opt"]), ","), "no-new-privileges:true") {
		t.Error("aedes must set no-new-privileges")
	}
	hc := p6t02Map(t, a["healthcheck"], "aedes healthcheck")
	if got := strings.Join(p6t02Strings(hc["test"]), " "); got != "CMD /aedes healthcheck" {
		t.Errorf("healthcheck = %q: the image has no shell or curl, the binary probes itself", got)
	}
	env := p6t02Map(t, a["environment"], "aedes environment")
	if env["AEDES_CONFIG"] != "/etc/aedes/config.yaml" {
		t.Errorf("AEDES_CONFIG = %v", env["AEDES_CONFIG"])
	}
	var mounted bool
	for _, v := range p6t02Strings(a["volumes"]) {
		mounted = mounted || strings.HasSuffix(v, ":/etc/aedes/config.yaml:ro")
	}
	if !mounted {
		t.Error("the configuration must be mounted read-only at /etc/aedes/config.yaml")
	}
	// The default publication is loopback only: TLS (a precondition of WebRTC) belongs to a reverse proxy.
	ports := p6t02Strings(a["ports"])
	if len(ports) != 1 || !strings.HasPrefix(ports[0], "${AEDES_BIND:-127.0.0.1}:") {
		t.Errorf("ports = %v, want the loopback default", ports)
	}
	// TURN secret: the very same variable feeds Aedes and coturn.
	coturn := p6t02Map(t, p6t02Services(t)["coturn"]["environment"], "coturn environment")
	if env["AEDES_TURN_SECRET"] != "${TURN_SECRET:-}" || coturn["TURN_SECRET"] != "${TURN_SECRET:-}" {
		t.Errorf("secret wiring: aedes=%v coturn=%v", env["AEDES_TURN_SECRET"], coturn["TURN_SECRET"])
	}
}

func TestP6T02ComposeCarriesNoSecret(t *testing.T) {
	for _, rel := range []string{"docker/docker-compose.yml", "docker/docker-compose.desktop.yml"} {
		doc := p6t02YAML(t, rel)
		for name, v := range p6t02Map(t, doc["services"], "services") {
			env, _ := p6t02Map(t, v, name)["environment"].(map[string]any)
			for k, val := range env {
				s, _ := val.(string)
				if p6t02SecretName.MatchString(k) && !p6t02EnvRef.MatchString(s) {
					t.Errorf("%s: %s.%s = %q: a secret comes from the environment (${VAR:-}), never from the file", rel, name, k, s)
				}
			}
		}
	}
	// .env.example: the secrets are empty placeholders, so that a copy that was not filled in fails at start-up.
	for _, line := range strings.Split(p6t02Read(t, "docker/.env.example"), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok || strings.HasPrefix(k, "#") {
			continue
		}
		if p6t02SecretName.MatchString(k) && v != "" {
			t.Errorf(".env.example: %s has a value (%q)", k, v)
		}
	}
	// litellm: keys are read from the environment of the container.
	lite := p6t02YAML(t, "docker/litellm/config.yaml")
	if gs := p6t02Map(t, lite["general_settings"], "general_settings"); !strings.HasPrefix(gs["master_key"].(string), "os.environ/") {
		t.Errorf("litellm master_key = %v", gs["master_key"])
	}
	for _, m := range lite["model_list"].([]any) {
		params := p6t02Map(t, p6t02Map(t, m, "model")["litellm_params"], "litellm_params")
		if k, ok := params["api_key"].(string); ok && !strings.HasPrefix(k, "os.environ/") {
			t.Errorf("litellm model %v carries a literal api_key", params["model"])
		}
	}
}

// Every ${VAR} the compose files read is documented in docker/.env.example.
func TestP6T02EnvExampleDocumentsEveryVariable(t *testing.T) {
	documented := map[string]bool{}
	for _, line := range strings.Split(p6t02Read(t, "docker/.env.example"), "\n") {
		if k, _, ok := strings.Cut(strings.TrimSpace(line), "="); ok && !strings.HasPrefix(k, "#") {
			documented[k] = true
		}
	}
	for _, rel := range []string{"docker/docker-compose.yml", "docker/docker-compose.desktop.yml"} {
		for _, line := range strings.Split(p6t02Read(t, rel), "\n") {
			if strings.HasPrefix(strings.TrimSpace(line), "#") {
				continue
			}
			for _, m := range p6t02VarRef.FindAllStringSubmatch(line, -1) {
				if !documented[m[1]] {
					t.Errorf("%s reads ${%s}, which docker/.env.example does not document", rel, m[1])
				}
			}
		}
	}
}

func p6t02Directives(conf string) map[string][]string {
	out := map[string][]string{}
	for _, line := range strings.Split(conf, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, _ := strings.Cut(line, "=")
		out[k] = append(out[k], v)
	}
	return out
}

func TestP6T02CoturnConfigHardening(t *testing.T) {
	d := p6t02Directives(p6t02Read(t, "docker/coturn/turnserver.conf"))
	for _, must := range []string{"use-auth-secret", "no-multicast-peers", "no-tcp-relay", "no-tls"} {
		if _, ok := d[must]; !ok {
			t.Errorf("turnserver.conf lacks %s", must)
		}
	}
	// The secret is appended at start-up from the environment, never written in the committed file; and the
	// directives that would weaken the setup are absent.
	for _, never := range []string{"static-auth-secret", "user", "allow-loopback-peers", "allowed-peer-ip", "cli-password", "lt-cred-mech", "no-auth", "web-admin", "cert", "pkey"} {
		if _, ok := d[never]; ok {
			t.Errorf("turnserver.conf must not set %s", never)
		}
	}
	if len(d["realm"]) != 1 || d["realm"][0] == "" {
		t.Errorf("realm = %v", d["realm"])
	}
	for _, q := range []string{"user-quota", "total-quota", "max-bps"} {
		if n, err := strconv.Atoi(strings.Join(d[q], "")); err != nil || n <= 0 {
			t.Errorf("%s = %v, want a positive number", q, d[q])
		}
	}
	var denied []struct{ lo, hi netip.Addr }
	for _, r := range d["denied-peer-ip"] {
		lo, hi, _ := strings.Cut(r, "-")
		if hi == "" {
			hi = lo
		}
		a, errA := netip.ParseAddr(lo)
		b, errB := netip.ParseAddr(hi)
		if errA != nil || errB != nil || a.Compare(b) > 0 {
			t.Fatalf("denied-peer-ip=%s is not a range", r)
		}
		denied = append(denied, struct{ lo, hi netip.Addr }{a, b})
	}
	covered := func(s string) bool {
		a := netip.MustParseAddr(s)
		for _, r := range denied {
			if r.lo.Is4() == a.Is4() && a.Compare(r.lo) >= 0 && a.Compare(r.hi) <= 0 {
				return true
			}
		}
		return false
	}
	for _, s := range []string{
		"10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.0.1", "192.168.255.255", "127.0.0.1", "127.255.255.254",
		"169.254.169.254", "100.64.0.1", "0.0.0.0", "240.0.0.1", "255.255.255.255", "::1", "fe80::1", "fd00::1", "fc00::1",
		// NAT64 local-use (RFC 8215) embeds IPv4 addresses behind a translator: 10.0.0.1 and 169.254.169.254.
		"64:ff9b:1::a00:1", "64:ff9b:1::a9fe:a9fe", "64:ff9b:1:ffff:ffff:ffff:ffff:ffff", "2001:db8::1", "2001:db8:ffff::1", "100::1", "100::ffff:ffff:ffff:ffff",
	} {
		if !covered(s) {
			t.Errorf("denied-peer-ip does not cover %s", s)
		}
	}
	// The ranges must not swallow the public Internet, where the browsers' relays are.
	for _, s := range []string{"8.8.8.8", "1.1.1.1", "172.15.255.255", "172.32.0.0", "192.169.0.1", "11.0.0.1", "100.128.0.1", "2606:4700::1111",
		"64:ff9b:2::1", "64:ff9b:0:ffff::1", "2001:db7::1", "2001:db9::1", "2001:4860:4860::8888", "100:0:0:1::1"} {
		if covered(s) {
			t.Errorf("denied-peer-ip covers the public address %s", s)
		}
	}
}

// The TURN URL of the example configuration matches the listener of the coturn configuration.
func TestP6T02ExampleConfigLoadsWithComposeEnvironment(t *testing.T) {
	path := filepath.Join(repoRoot(t), "docker", "config.example.yaml")
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("docker/config.example.yaml is tracked but cannot be read: %v", err)
	}
	cfg, warns, err := config.Load(path, []string{
		// What the aedes service of the compose file passes (docker/docker-compose.yml, environment:).
		"AEDES_AUTH_SECRET=" + p6t02RandomHex(t),
		"AEDES_TURN_SECRET=" + p6t02RandomHex(t),
		"AEDES_TURN_HOST=turn.example.com",
		"AEDES_SERVER_PUBLIC_URL=https://meet.example.com",
		"AEDES_SERVER_TRUSTED_PROXIES=",
		"LITELLM_MASTER_KEY=",
	})
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	// The stack must come up quietly: a warning at every boot teaches operators to ignore warnings.
	for _, w := range warns {
		if w.Level == config.LevelWarn {
			t.Errorf("the example configuration warns at start-up: %s", w)
		}
	}
	listen := p6t02Directives(p6t02Read(t, "docker/coturn/turnserver.conf"))["listening-port"]
	if len(cfg.TURN.TURNURLs) != 1 || len(listen) != 1 || cfg.TURN.TURNURLs[0] != "turn:turn.example.com:"+listen[0] {
		t.Errorf("turn_urls = %v, coturn listening-port = %v", cfg.TURN.TURNURLs, listen)
	}
	// The healthcheck probes the loopback: no IP allow-list may lock it out.
	if len(cfg.HTTP.IPAllow) != 0 {
		t.Errorf("http.ip_allow = %v: the healthcheck of the aedes service would get 403", cfg.HTTP.IPAllow)
	}
	if cfg.AI.Enabled {
		t.Error("the example enables AI: no provider is running in the default stack")
	}
}

// The entrypoint of the coturn service renders the final configuration; run it without Docker.
func TestP6T02CoturnEntrypointRendersTheConfiguration(t *testing.T) {
	coturn := p6t02Services(t)["coturn"]
	ep := p6t02Strings(coturn["entrypoint"])
	if len(ep) != 3 || ep[0] != "/bin/sh" || ep[1] != "-c" {
		t.Fatalf("entrypoint = %q", ep)
	}
	// Undo the compose escaping and redirect the three fixed paths and the final exec into a temporary directory.
	dir := t.TempDir()
	base := filepath.Join(repoRoot(t), "docker", "coturn", "turnserver.conf")
	out := filepath.Join(dir, "turnserver.conf")
	script := strings.ReplaceAll(ep[2], "$$", "$")
	for from, to := range map[string]string{
		"/etc/coturn/turnserver.conf": base,
		"/run/coturn/turnserver.conf": out,
		`exec turnserver -c "$conf"`:  `echo started`,
	} {
		if !strings.Contains(script, from) {
			t.Fatalf("the entrypoint no longer contains %q", from)
		}
		script = strings.ReplaceAll(script, from, to)
	}
	run := func(env ...string) (string, error) {
		_ = os.Remove(out)
		cmd := exec.Command("/bin/sh", "-c", script) // #nosec G204 -- the script is the committed compose entrypoint
		cmd.Env = append([]string{"PATH=" + os.Getenv("PATH")}, env...)
		b, err := cmd.CombinedOutput()
		return string(b), err
	}

	for _, short := range []string{"", "tooshort", strings.Repeat("x", 31)} {
		msg, err := run("TURN_SECRET="+short, "TURN_MIN_PORT=49152", "TURN_MAX_PORT=65535")
		if err == nil || !strings.Contains(msg, "TURN_SECRET") {
			t.Errorf("secret %q: want a refusal naming TURN_SECRET, got err=%v output=%q", short, err, msg)
		}
		if _, statErr := os.Stat(out); statErr == nil {
			t.Errorf("secret %q: a configuration was rendered anyway", short)
		}
	}

	secret := strings.Repeat("0123456789abcdef", 2) + "#$&|/"
	msg, err := run("TURN_SECRET="+secret, "TURN_MIN_PORT=49160", "TURN_MAX_PORT=49359", "TURN_EXTERNAL_IP=203.0.113.9", "TURN_ALLOWED_PEER_IP=192.168.1.10")
	if err != nil || !strings.Contains(msg, "started") {
		t.Fatalf("entrypoint: %v %q", err, msg)
	}
	if strings.Contains(msg, secret) {
		t.Error("the entrypoint printed the secret")
	}
	rendered, err := os.ReadFile(out) // #nosec G304 -- temporary file of this test
	if err != nil {
		t.Fatal(err)
	}
	d := p6t02Directives(string(rendered))
	for k, want := range map[string]string{
		"static-auth-secret": secret, "min-port": "49160", "max-port": "49359", "external-ip": "203.0.113.9", "allowed-peer-ip": "192.168.1.10",
	} {
		if len(d[k]) != 1 || d[k][0] != want {
			t.Errorf("rendered %s = %q, want %q", k, d[k], want)
		}
	}
	if _, ok := d["use-auth-secret"]; !ok || len(d["denied-peer-ip"]) < 10 {
		t.Error("the rendered configuration lost the committed directives")
	}

	// Optional lines are absent when their variable is empty.
	if _, err := run("TURN_SECRET="+secret, "TURN_MIN_PORT=49152", "TURN_MAX_PORT=65535", "TURN_EXTERNAL_IP=", "TURN_ALLOWED_PEER_IP="); err != nil {
		t.Fatal(err)
	}
	rendered, _ = os.ReadFile(out) // #nosec G304 -- temporary file of this test
	d = p6t02Directives(string(rendered))
	if _, ok := d["external-ip"]; ok {
		t.Error("external-ip rendered although TURN_EXTERNAL_IP is empty")
	}
	if _, ok := d["allowed-peer-ip"]; ok {
		t.Error("allowed-peer-ip rendered although TURN_ALLOWED_PEER_IP is empty")
	}
}

// The litellm service refuses to start without a master key shaped like sk-...; run its entrypoint without Docker.
func TestP6T02LiteLLMEntrypointRefusesWithoutAMasterKey(t *testing.T) {
	ep := p6t02Strings(p6t02Services(t)["litellm"]["entrypoint"])
	if len(ep) != 3 || ep[0] != "/bin/sh" || ep[1] != "-c" {
		t.Fatalf("entrypoint = %q", ep)
	}
	script := strings.ReplaceAll(ep[2], "$$", "$")
	const handOver = "exec docker/prod_entrypoint.sh --config /app/config.yaml --port 4000"
	if !strings.Contains(script, handOver) {
		t.Fatalf("the entrypoint no longer hands over to the image entrypoint with the config and the port:\n%s", script)
	}
	script = strings.ReplaceAll(script, handOver, "echo started")
	run := func(env ...string) (string, error) {
		cmd := exec.Command("/bin/sh", "-c", script) // #nosec G204 -- the script is the committed compose entrypoint
		cmd.Env = append([]string{"PATH=" + os.Getenv("PATH")}, env...)
		b, err := cmd.CombinedOutput()
		return string(b), err
	}
	for _, bad := range []string{"", "abc", "sk-", "SK-abcdef", "key-sk-abc"} {
		out, err := run("LITELLM_MASTER_KEY=" + bad)
		if err == nil || strings.Contains(out, "started") || !strings.Contains(out, "LITELLM_MASTER_KEY") {
			t.Errorf("master key %q: want a refusal naming LITELLM_MASTER_KEY, got err=%v output=%q", bad, err, out)
		}
	}
	if out, err := run(); err == nil || strings.Contains(out, "started") {
		t.Errorf("unset master key: want a refusal, got err=%v output=%q", err, out)
	}
	if out, err := run("LITELLM_MASTER_KEY=sk-" + p6t02RandomHex(t)); err != nil || !strings.Contains(out, "started") {
		t.Errorf("a valid key must start the proxy: err=%v output=%q", err, out)
	}
	if hc := p6t02Strings(p6t02Map(t, p6t02Services(t)["litellm"]["healthcheck"], "healthcheck")["test"]); len(hc) == 0 || hc[0] != "CMD" {
		t.Errorf("litellm healthcheck = %q", hc)
	}
}

// The Docker Desktop override publishes the relay range the entrypoint is told to use.
func TestP6T02DesktopOverrideMatchesTheRelayRange(t *testing.T) {
	raw := p6t02Read(t, "docker/docker-compose.desktop.yml")
	if !strings.Contains(raw, "network_mode: !reset null") {
		t.Error("the override must drop network_mode: host")
	}
	co := p6t02Map(t, p6t02Map(t, p6t02YAML(t, "docker/docker-compose.desktop.yml")["services"], "services")["coturn"], "coturn")
	env := p6t02Map(t, co["environment"], "environment")
	want := env["TURN_MIN_PORT"].(string) + "-" + env["TURN_MAX_PORT"].(string)
	var haveRange, haveSTUN bool
	for _, p := range p6t02Strings(co["ports"]) {
		haveRange = haveRange || p == want+":"+want+"/udp"
		haveSTUN = haveSTUN || p == "3478:3478/udp"
	}
	if !haveRange || !haveSTUN {
		t.Errorf("ports = %v, want 3478/udp and %s/udp", co["ports"], want)
	}
	base := p6t02Services(t)["coturn"]
	if base["network_mode"] != "host" {
		t.Errorf("base coturn network_mode = %v, want host (UDP relay range)", base["network_mode"])
	}
}
