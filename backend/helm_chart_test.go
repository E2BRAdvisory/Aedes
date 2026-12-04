package backend_test

// deploy/helm is the Helm chart that release.yml packages and pushes to GHCR. Like the plain manifests of deploy/kubernetes
// (p6t09_kubernetes_test.go), nobody installs it on every commit, so these tests keep its properties from drifting. They
// render the chart with the helm binary and are skipped when it is not on the PATH (docs/release-checklist.md lists it):
//
//   - TestHelmChartRendersHardened: every pod (server, coturn, helm test) is non-root, read-only, without privilege
//     escalation or capabilities, with the default seccomp profile; every third-party image is pinned by digest;
//   - TestHelmChartServerConfigLoads: the rendered config.yaml loads with the real loader and the environment of the
//     Deployment, with every optional secret enabled: no warning, so every *_FILE variable is a name the server knows;
//   - TestHelmChartTestPodIsolation: the helm-test pod is never selected by the Service or the server NetworkPolicy, and
//     the NetworkPolicy admits it (otherwise `helm test` fails with the default values);
//   - TestHelmChartCoturnConfigIsTheComposeConfiguration: the coturn directives (denied-peer-ip is the third copy of the SSRF
//     policy) and image are those of docker/;
//   - TestHelmChartRefusesReplicas: more than one replica does not render (rooms are process-local, [01] OQ-1);
//   - TestHelmChartVersionFollowsTheChangelog: version and appVersion of Chart.yaml are the newest released version.

import (
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

const helmChartRel = "deploy/helm"

// helmFullValues turns on every optional part of the chart.
const helmFullValues = `
ingress:
  enabled: true
  host: meet.example.org
issuer:
  create: true
  email: ops@example.org
coturn:
  enabled: true
externalSecrets:
  enabled: true
  remoteKey: aedes/prod
serviceAccount:
  create: true
secret:
  oidcClientSecretKey: oidc-client-secret
  webhookSecretKey: webhook-secret
  gifKlipyKey: gif-klipy-key
  metricsTokenKey: metrics-token
  slackSigningSecretKey: slack-signing-secret
  mattermostTokenKey: mattermost-token
  smtpPasswordKey: smtp-password
  aiProviderSecretKeys:
    OPEN_ROUTER: openrouter-api-key
config:
  server:
    trusted_proxies: ["10.42.0.0/16"]
  turn:
    turn_urls: ["turn:203.0.113.10:3478"]
extraConfig:
  ai:
    providers:
      - id: open-router
        name: OpenRouter
        base_url: https://openrouter.ai/api/v1
        default_model: openai/gpt-4o-mini
        models: [openai/gpt-4o-mini]
`

// helmTemplate renders the chart; extra values (YAML) are passed as a values file.
func helmTemplate(t *testing.T, values string, args ...string) (map[string]map[string]any, error) {
	t.Helper()
	helm, err := exec.LookPath("helm")
	if err != nil {
		t.Skip("helm is not on the PATH: install it to check deploy/helm (docs/release-checklist.md)")
	}
	cmdArgs := []string{"template", "t", filepath.Join(repoRoot(t), filepath.FromSlash(helmChartRel)), "--namespace", "aedes"}
	if values != "" {
		f := filepath.Join(t.TempDir(), "values.yaml")
		if err := os.WriteFile(f, []byte(values), 0o600); err != nil {
			t.Fatal(err)
		}
		cmdArgs = append(cmdArgs, "--values", f)
	}
	cmdArgs = append(cmdArgs, args...)
	out, err := exec.Command(helm, cmdArgs...).CombinedOutput() // #nosec G204 -- the helm binary with arguments fixed by the tests
	if err != nil {
		return nil, errors.New(string(out))
	}
	docs := map[string]map[string]any{}
	dec := yaml.NewDecoder(strings.NewReader(string(out)))
	for {
		var doc map[string]any
		err := dec.Decode(&doc)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("helm template produced invalid YAML: %v", err)
		}
		if doc == nil {
			continue
		}
		kind, _ := doc["kind"].(string)
		name, _ := p6t09At(doc, "metadata", "name").(string)
		key := kind + "/" + name
		if _, dup := docs[key]; dup {
			t.Fatalf("helm template renders %s twice", key)
		}
		docs[key] = doc
	}
	return docs, nil
}

func helmMust(t *testing.T, values string, args ...string) map[string]map[string]any {
	t.Helper()
	docs, err := helmTemplate(t, values, args...)
	if err != nil {
		t.Fatalf("helm template: %v", err)
	}
	return docs
}

func helmDoc(t *testing.T, docs map[string]map[string]any, key string) map[string]any {
	t.Helper()
	d, ok := docs[key]
	if !ok {
		keys := make([]string, 0, len(docs))
		for k := range docs {
			keys = append(keys, k)
		}
		t.Fatalf("the chart renders no %s (it renders %v)", key, keys)
	}
	return d
}

// helmPodSpec returns the pod spec of a workload or of a bare Pod.
func helmPodSpec(d map[string]any) map[string]any {
	if d["kind"] == "Pod" {
		s, _ := d["spec"].(map[string]any)
		return s
	}
	s, _ := p6t09At(d, "spec", "template", "spec").(map[string]any)
	return s
}

func helmPodLabels(d map[string]any) map[string]any {
	if d["kind"] == "Pod" {
		l, _ := p6t09At(d, "metadata", "labels").(map[string]any)
		return l
	}
	l, _ := p6t09At(d, "spec", "template", "metadata", "labels").(map[string]any)
	return l
}

// helmSelects reports whether every key of selector is in labels with the same value (matchLabels semantics).
func helmSelects(selector, labels map[string]any) bool {
	if len(selector) == 0 {
		return true
	}
	for k, v := range selector {
		if labels[k] != v {
			return false
		}
	}
	return true
}

func TestHelmChartRendersHardened(t *testing.T) {
	for name, values := range map[string]string{"default values": "", "everything enabled": helmFullValues} {
		t.Run(name, func(t *testing.T) {
			pods := 0
			for key, d := range helmMust(t, values) {
				switch d["kind"] {
				case "Deployment", "DaemonSet", "StatefulSet", "Pod", "Job", "CronJob":
				default:
					continue
				}
				pods++
				pod := helmPodSpec(d)
				if pod["automountServiceAccountToken"] != false {
					t.Errorf("%s: automountServiceAccountToken must be false (nothing talks to the Kubernetes API)", key)
				}
				podSC, _ := pod["securityContext"].(map[string]any)
				if p6t09At(podSC, "runAsNonRoot") != true || p6t09At(podSC, "seccompProfile", "type") != "RuntimeDefault" {
					t.Errorf("%s: pod securityContext %v: want runAsNonRoot and seccomp RuntimeDefault", key, podSC)
				}
				if pod["hostNetwork"] == true && !strings.Contains(key, "coturn") {
					t.Errorf("%s: hostNetwork is for coturn only", key)
				}
				for _, c := range p6t09List(pod["containers"]) {
					sc, _ := c["securityContext"].(map[string]any)
					if p6t09At(sc, "allowPrivilegeEscalation") != false || p6t09At(sc, "readOnlyRootFilesystem") != true {
						t.Errorf("%s/%v: allowPrivilegeEscalation false and readOnlyRootFilesystem true are required", key, c["name"])
					}
					if drop := p6t09Strs(p6t09At(sc, "capabilities", "drop")); len(drop) != 1 || drop[0] != "ALL" {
						t.Errorf("%s/%v: capabilities.drop = %v, want [ALL]", key, c["name"], drop)
					}
					img, _ := c["image"].(string)
					if !strings.HasPrefix(img, "ghcr.io/e2bradvisory/aedes:") && !strings.Contains(img, "@sha256:") {
						t.Errorf("%s/%v: image %q is not pinned by digest", key, c["name"], img)
					}
				}
			}
			if pods == 0 {
				t.Fatal("no workload rendered: the scan is broken")
			}
		})
	}
}

func TestHelmChartServerConfigLoads(t *testing.T) {
	docs := helmMust(t, helmFullValues)
	raw, _ := p6t09At(helmDoc(t, docs, "ConfigMap/t-aedes-config"), "data", "config.yaml").(string)
	if raw == "" {
		t.Fatal("the ConfigMap has no config.yaml")
	}
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(cfgPath, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	dep := helmDoc(t, docs, "Deployment/t-aedes")
	cs := p6t09List(p6t09At(dep, "spec", "template", "spec", "containers"))
	if len(cs) != 1 {
		t.Fatalf("the Deployment has %d containers, want 1", len(cs))
	}
	// Every *_FILE variable reads a file of the secret volume, and every projected key is read by a variable.
	projected := map[string]bool{}
	for _, v := range p6t09List(p6t09At(dep, "spec", "template", "spec", "volumes")) {
		if v["name"] == "secrets" {
			for _, it := range p6t09List(p6t09At(v, "secret", "items")) {
				p, _ := it["path"].(string)
				projected[p] = true
			}
		}
	}
	var env []string
	read := map[string]bool{}
	for _, e := range p6t09List(cs[0]["env"]) {
		name, _ := e["name"].(string)
		val, _ := e["value"].(string)
		if _, from := e["valueFrom"]; from {
			t.Errorf("%s comes from valueFrom: secrets are mounted files, never environment values", name)
		}
		if !strings.HasPrefix(name, "AEDES_") || name == "AEDES_CONFIG" {
			continue
		}
		if strings.HasSuffix(name, "_FILE") {
			if !strings.HasPrefix(val, "/run/secrets/aedes/") || !projected[filepath.Base(val)] {
				t.Errorf("%s = %s: not a file of the projected secret volume %v", name, val, projected)
			}
			read[filepath.Base(val)] = true
			f := filepath.Join(dir, filepath.Base(val))
			if err := os.WriteFile(f, []byte(p6t02RandomHex(t)+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			val = f
		}
		env = append(env, name+"="+val)
	}
	for p := range projected {
		if !read[p] {
			t.Errorf("the secret key %s is mounted but no *_FILE variable reads it", p)
		}
	}
	if len(projected) != 10 {
		t.Errorf("%d secret files are projected, want 10 (auth, turn, the 7 optional ones and one AI provider)", len(projected))
	}
	cfg, warns, err := config.Load(cfgPath, env)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	for _, w := range warns {
		if w.Level == config.LevelWarn {
			t.Errorf("the configuration warns at start-up: %s", w)
		}
	}
	if cfg.Server.PublicURL != "https://meet.example.org" {
		t.Errorf("server.public_url = %q, want the https URL of the Ingress host", cfg.Server.PublicURL)
	}
	if cfg.Server.Listen != ":3000" {
		t.Errorf("server.listen = %q, want :3000 (containerPort)", cfg.Server.Listen)
	}
	p6t09CheckTrustedProxies(t, cfg.Server.TrustedProxies)
	grace, _ := p6t09At(dep, "spec", "template", "spec", "terminationGracePeriodSeconds").(int)
	if sd := cfg.Server.ShutdownTimeout.Std().Seconds(); sd <= 0 || int(sd) >= grace {
		t.Errorf("server.shutdown_timeout = %vs, terminationGracePeriodSeconds = %d: the shutdown must end before SIGKILL", sd, grace)
	}
	if v := p6t09EnvValue(cs[0], "AEDES_CONFIG"); v != "/etc/aedes/config.yaml" {
		t.Errorf("AEDES_CONFIG = %q, want the path the configMap volume is mounted at", v)
	}
}

func TestHelmChartTestPodIsolation(t *testing.T) {
	docs := helmMust(t, "")
	testPod := helmDoc(t, docs, "Pod/t-aedes-test-readyz")
	testLabels := helmPodLabels(testPod)
	server := helmPodLabels(helmDoc(t, docs, "Deployment/t-aedes"))
	svcSel, _ := p6t09At(helmDoc(t, docs, "Service/t-aedes"), "spec", "selector").(map[string]any)
	if !helmSelects(svcSel, server) {
		t.Errorf("the Service selector %v does not select the server pod %v", svcSel, server)
	}
	if helmSelects(svcSel, testLabels) {
		t.Errorf("the Service selector %v selects the helm-test pod %v: it would join the endpoints", svcSel, testLabels)
	}
	np := helmDoc(t, docs, "NetworkPolicy/t-aedes-allow-ingress-controller")
	npSel, _ := p6t09At(np, "spec", "podSelector", "matchLabels").(map[string]any)
	if !helmSelects(npSel, server) || helmSelects(npSel, testLabels) {
		t.Errorf("the NetworkPolicy podSelector %v must select the server and not the helm-test pod", npSel)
	}
	admitted := false
	for _, rule := range p6t09List(p6t09At(np, "spec", "ingress")) {
		for _, from := range p6t09List(rule["from"]) {
			sel, ok := p6t09At(from, "podSelector", "matchLabels").(map[string]any)
			if ok && from["namespaceSelector"] == nil && helmSelects(sel, testLabels) && !helmSelects(sel, server) {
				admitted = true
			}
		}
	}
	if !admitted {
		t.Error("the NetworkPolicy does not admit the helm-test pod: `helm test` would time out with the default values")
	}
}

func TestHelmChartCoturnConfigIsTheComposeConfiguration(t *testing.T) {
	docs := helmMust(t, helmFullValues)
	got, _ := p6t09At(helmDoc(t, docs, "ConfigMap/t-aedes-coturn-config"), "data", "turnserver.conf").(string)
	want := p6t02Directives(p6t02Read(t, "docker/coturn/turnserver.conf"))
	have := p6t02Directives(got)
	for k, v := range want {
		if strings.Join(have[k], "|") != strings.Join(v, "|") {
			t.Errorf("coturn %s = %v, docker/coturn/turnserver.conf has %v", k, have[k], v)
		}
	}
	for k := range have {
		if _, ok := want[k]; !ok {
			t.Errorf("coturn sets %s, which docker/coturn/turnserver.conf does not", k)
		}
	}
	ds := helmDoc(t, docs, "DaemonSet/t-aedes-coturn")
	cs := p6t09List(p6t09At(ds, "spec", "template", "spec", "containers"))
	compose := p6t02Services(t)["coturn"]["image"].(string)
	if len(cs) != 1 || cs[0]["image"] != compose {
		t.Errorf("coturn image = %v, compose = %s: want the same tag@digest", cs, compose)
	}
	if ns := p6t09At(ds, "metadata", "namespace"); ns == "aedes" {
		t.Error("coturn runs in the server namespace: it needs hostNetwork, which the restricted namespace forbids")
	}
}

func TestHelmChartRefusesReplicas(t *testing.T) {
	if _, err := helmTemplate(t, "replicaCount: 2\n"); err == nil || !strings.Contains(err.Error(), "replicaCount") {
		t.Errorf("replicaCount 2 rendered (err %v): rooms are process-local, one replica only", err)
	}
	if _, err := helmTemplate(t, "issuer:\n  create: true\n"); err == nil || !strings.Contains(err.Error(), "issuer.email") {
		t.Errorf("issuer.create without an e-mail rendered (err %v)", err)
	}
}

func TestHelmChartVersionFollowsTheChangelog(t *testing.T) {
	var chart struct {
		Version    string `yaml:"version"`
		AppVersion string `yaml:"appVersion"`
	}
	if err := yaml.Unmarshal([]byte(relRead(t, helmChartRel+"/Chart.yaml")), &chart); err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?m)^## \[(\d+\.\d+\.\d+)\] - \d{4}-\d{2}-\d{2}$`).FindStringSubmatch(relRead(t, "CHANGELOG.md"))
	if m == nil {
		t.Fatal("CHANGELOG.md has no dated version heading")
	}
	if chart.Version != m[1] || chart.AppVersion != m[1] {
		t.Errorf("Chart.yaml version %q, appVersion %q: want both = %s, the newest release of CHANGELOG.md "+
			"(release.yml publishes the chart with the tag; the copy in the repository must install the same image)", chart.Version, chart.AppVersion, m[1])
	}
}
