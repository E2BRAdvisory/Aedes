package backend_test

// P6-T09: deploy/kubernetes/*.yaml are manifests nobody applies in CI on every commit; these tests keep their security
// and operational properties from drifting: hardened containers, pinned images, no Secret object and no secret in an
// environment variable, probes and grace period aligned with the server, one replica (rooms are process-local, [01]
// OQ-1), hostNetwork only on coturn, and the coturn configuration (denied-peer-ip, the third copy of the SSRF policy)
// identical to docker/coturn/turnserver.conf. The ConfigMap with the server configuration is loaded by the real loader.

import (
	"bytes"
	"errors"
	"io"
	"net/netip"
	"net/url"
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

const p6t09Dir = "deploy/kubernetes"

var p6t09Files = []string{"config.yaml", "coturn.yaml", "deployment.yaml", "ingress.yaml", "networkpolicy.yaml", "service.yaml"}

// p6t09Docs returns every YAML document of deploy/kubernetes, keyed by "<Kind>/<name>".
func p6t09Docs(t *testing.T) map[string]map[string]any {
	t.Helper()
	out := map[string]map[string]any{}
	for _, f := range p6t09Files {
		raw := p6t09Read(t, f)
		dec := yaml.NewDecoder(strings.NewReader(raw))
		for {
			var doc map[string]any
			err := dec.Decode(&doc)
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				t.Fatalf("%s: %v", f, err)
			}
			if doc == nil {
				continue // a document that holds only comments
			}
			kind, _ := doc["kind"].(string)
			name, _ := p6t09At(doc, "metadata", "name").(string)
			if kind == "" || name == "" {
				t.Fatalf("%s: a document without kind or metadata.name", f)
			}
			key := kind + "/" + name
			if _, dup := out[key]; dup {
				t.Fatalf("%s: %s is defined twice", f, key)
			}
			out[key] = doc
		}
	}
	return out
}

func p6t09Read(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(repoRoot(t), filepath.FromSlash(p6t09Dir), name)) // #nosec G304 -- fixed names inside the repository
	if err != nil {
		t.Fatalf("%s/%s is part of the task but cannot be read: %v", p6t09Dir, name, err)
	}
	return string(b)
}

// p6t09At walks maps (string keys) and lists (int keys); nil when the path does not exist.
func p6t09At(v any, path ...any) any {
	for _, k := range path {
		switch key := k.(type) {
		case string:
			m, ok := v.(map[string]any)
			if !ok {
				return nil
			}
			v = m[key]
		case int:
			l, ok := v.([]any)
			if !ok || key < 0 || key >= len(l) {
				return nil
			}
			v = l[key]
		}
	}
	return v
}

func p6t09List(v any) []map[string]any {
	var out []map[string]any
	l, _ := v.([]any)
	for _, e := range l {
		if m, ok := e.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

func p6t09Strs(v any) []string {
	var out []string
	l, _ := v.([]any)
	for _, e := range l {
		if s, ok := e.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func p6t09Doc(t *testing.T, key string) map[string]any {
	t.Helper()
	d, ok := p6t09Docs(t)[key]
	if !ok {
		t.Fatalf("%s/*: no %s", p6t09Dir, key)
	}
	return d
}

type p6t09Workload struct {
	Key  string
	Doc  map[string]any
	Pod  map[string]any // spec.template.spec
	Name string
}

func p6t09Workloads(t *testing.T) []p6t09Workload {
	t.Helper()
	var out []p6t09Workload
	for key, d := range p6t09Docs(t) {
		if k, _ := d["kind"].(string); k == "Deployment" || k == "DaemonSet" || k == "StatefulSet" || k == "Job" || k == "CronJob" || k == "Pod" || k == "ReplicaSet" {
			pod, _ := p6t09At(d, "spec", "template", "spec").(map[string]any)
			out = append(out, p6t09Workload{Key: key, Doc: d, Pod: pod, Name: key})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	if len(out) != 2 {
		t.Fatalf("workloads = %d, want the Deployment aedes and the DaemonSet coturn", len(out))
	}
	return out
}

func p6t09Container(t *testing.T, key string) map[string]any {
	t.Helper()
	for _, w := range p6t09Workloads(t) {
		if w.Key == key {
			cs := p6t09List(w.Pod["containers"])
			if len(cs) != 1 {
				t.Fatalf("%s: %d containers, want 1", key, len(cs))
			}
			return cs[0]
		}
	}
	t.Fatalf("no %s", key)
	return nil
}

func TestP6T09ManifestsAndNamespaces(t *testing.T) {
	entries, err := os.ReadDir(filepath.Join(repoRoot(t), filepath.FromSlash(p6t09Dir)))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	if got, want := strings.Join(names, ","), strings.Join(p6t09Files, ","); got != want {
		t.Errorf("files = %s, want %s (the task's files and nothing a `kubectl apply -f` would also pick up)", got, want)
	}
	// Object -> namespace it must live in ("" for cluster-scoped ones).
	want := map[string]string{
		"Namespace/aedes": "", "Namespace/aedes-turn": "",
		"ConfigMap/aedes-config": "aedes", "Deployment/aedes": "aedes", "Service/aedes": "aedes", "Ingress/aedes": "aedes",
		"NetworkPolicy/aedes-allow-ingress-controller": "aedes",
		"ConfigMap/aedes-turn-config":                  "aedes-turn", "ConfigMap/aedes-turn-settings": "aedes-turn", "DaemonSet/coturn": "aedes-turn",
	}
	for key, d := range p6t09Docs(t) {
		ns, known := want[key]
		if !known {
			t.Errorf("unexpected object %s", key)
			continue
		}
		delete(want, key)
		if got, _ := p6t09At(d, "metadata", "namespace").(string); got != ns {
			t.Errorf("%s: namespace = %q, want %q", key, got, ns)
		}
	}
	for key := range want {
		t.Errorf("missing object %s", key)
	}
}

// Pod Security: the namespace of the server enforces "restricted"; hostNetwork (coturn) is confined to a namespace of its
// own that enforces "privileged" and holds nothing else.
func TestP6T09PodSecurityLabels(t *testing.T) {
	const psa = "pod-security.kubernetes.io/"
	hostNet := map[string]bool{}
	inNS := map[string]int{}
	for _, w := range p6t09Workloads(t) {
		ns, _ := p6t09At(w.Doc, "metadata", "namespace").(string)
		inNS[ns]++
		if w.Pod["hostNetwork"] == true {
			hostNet[ns] = true
		}
	}
	for _, name := range []string{"aedes", "aedes-turn"} {
		ns := p6t09Doc(t, "Namespace/"+name)
		enforce := p6t09At(ns, "metadata", "labels", psa+"enforce")
		want := "restricted"
		if hostNet[name] {
			want = "privileged"
		}
		if enforce != want {
			t.Errorf("namespace %s: %s = %v, want %s", name, psa+"enforce", enforce, want)
		}
		if want == "restricted" {
			for _, mode := range []string{"warn", "audit"} {
				if p6t09At(ns, "metadata", "labels", psa+mode) != "restricted" {
					t.Errorf("namespace %s: %s%s is not restricted", name, psa, mode)
				}
			}
		}
	}
	if !hostNet["aedes-turn"] || hostNet["aedes"] || inNS["aedes"] != 1 || inNS["aedes-turn"] != 1 {
		t.Errorf("hostNetwork namespaces = %v, workloads per namespace = %v: want coturn alone in aedes-turn", hostNet, inNS)
	}
	// Everything a workload mounts or reads from a ConfigMap lives in its own namespace.
	cms := map[string]bool{}
	for key, d := range p6t09Docs(t) {
		if strings.HasPrefix(key, "ConfigMap/") {
			cms[p6t09At(d, "metadata", "namespace").(string)+"/"+p6t09At(d, "metadata", "name").(string)] = true
		}
	}
	for _, w := range p6t09Workloads(t) {
		ns, _ := p6t09At(w.Doc, "metadata", "namespace").(string)
		for _, v := range p6t09List(w.Pod["volumes"]) {
			if cm, ok := v["configMap"].(map[string]any); ok && !cms[ns+"/"+cm["name"].(string)] {
				t.Errorf("%s: ConfigMap %v is not defined in namespace %s", w.Key, cm["name"], ns)
			}
		}
		for _, c := range p6t09List(w.Pod["containers"]) {
			for _, e := range p6t09List(c["env"]) {
				if ref, ok := p6t09At(e, "valueFrom", "configMapKeyRef").(map[string]any); ok && !cms[ns+"/"+ref["name"].(string)] {
					t.Errorf("%s: ConfigMap %v is not defined in namespace %s", w.Key, ref["name"], ns)
				}
			}
		}
	}
}

// No Secret object is applied (a placeholder re-applied would overwrite the real value) and no committed value looks
// like a secret.
func TestP6T09NoSecretObjectAndNoSecretInEnvironment(t *testing.T) {
	for key := range p6t09Docs(t) {
		if strings.HasPrefix(key, "Secret/") {
			t.Errorf("%s: a Secret manifest in the applied directory (create it out of band, see config.yaml)", key)
		}
	}
	secretName := regexp.MustCompile(`(?i)(SECRET|KEY|PASSWORD|TOKEN)`)
	for _, w := range p6t09Workloads(t) {
		for _, c := range p6t09List(w.Pod["containers"]) {
			for _, e := range p6t09List(c["env"]) {
				name, _ := e["name"].(string)
				if ref := p6t09At(e, "valueFrom", "secretKeyRef"); ref != nil {
					t.Errorf("%s: env %s comes from a secretKeyRef: secrets reach the container as files", w.Key, name)
				}
				if secretName.MatchString(name) && !strings.HasSuffix(name, "_FILE") {
					t.Errorf("%s: env %s looks like a secret and is not a *_FILE path", w.Key, name)
				}
			}
		}
	}
	// ConfigMaps carry no secret-looking key with a value (the config file keeps secrets out: see the loader test below).
	raw := p6t09Read(t, "config.yaml")
	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "#") {
			continue
		}
		k, v, ok := strings.Cut(trimmed, ":")
		if ok && regexp.MustCompile(`(?i)(secret|password|token|api_key)`).MatchString(k) && strings.TrimSpace(v) != "" {
			t.Errorf("config.yaml: %q carries a value", trimmed)
		}
	}
}

func TestP6T09ContainersAreHardened(t *testing.T) {
	for _, w := range p6t09Workloads(t) {
		podSC, _ := w.Pod["securityContext"].(map[string]any)
		if podSC["runAsNonRoot"] != true {
			t.Errorf("%s: pod securityContext.runAsNonRoot is not true", w.Key)
		}
		if p6t09At(podSC, "seccompProfile", "type") != "RuntimeDefault" {
			t.Errorf("%s: pod seccompProfile.type is not RuntimeDefault", w.Key)
		}
		if w.Pod["automountServiceAccountToken"] != false {
			t.Errorf("%s: automountServiceAccountToken is not false (nothing here talks to the API)", w.Key)
		}
		for _, k := range []string{"hostPID", "hostIPC"} {
			if w.Pod[k] == true {
				t.Errorf("%s: %s", w.Key, k)
			}
		}
		for _, v := range p6t09List(w.Pod["volumes"]) {
			if v["hostPath"] != nil {
				t.Errorf("%s: volume %v is a hostPath", w.Key, v["name"])
			}
		}
		containers := p6t09List(w.Pod["containers"])
		if len(containers) == 0 || len(p6t09List(w.Pod["initContainers"])) != 0 {
			t.Fatalf("%s: containers = %d, initContainers = %d", w.Key, len(containers), len(p6t09List(w.Pod["initContainers"])))
		}
		for _, c := range containers {
			name, _ := c["name"].(string)
			sc, _ := c["securityContext"].(map[string]any)
			if sc["allowPrivilegeEscalation"] != false {
				t.Errorf("%s/%s: allowPrivilegeEscalation is not false", w.Key, name)
			}
			if sc["readOnlyRootFilesystem"] != true {
				t.Errorf("%s/%s: readOnlyRootFilesystem is not true", w.Key, name)
			}
			if sc["runAsNonRoot"] != true {
				t.Errorf("%s/%s: runAsNonRoot is not true", w.Key, name)
			}
			if sc["privileged"] == true {
				t.Errorf("%s/%s: privileged", w.Key, name)
			}
			if uid, ok := sc["runAsUser"].(int); !ok || uid < 1000 {
				t.Errorf("%s/%s: runAsUser = %v, want an explicit non-root uid", w.Key, name, sc["runAsUser"])
			}
			if !p6t09Contains(p6t09Strs(p6t09At(sc, "capabilities", "drop")), "ALL") {
				t.Errorf("%s/%s: capabilities.drop does not contain ALL", w.Key, name)
			}
			wantAdd := []string(nil)
			if strings.HasPrefix(w.Key, "DaemonSet/coturn") {
				wantAdd = []string{"NET_BIND_SERVICE"} // the coturn binary's file capability; see coturn.yaml
			}
			if got := p6t09Strs(p6t09At(sc, "capabilities", "add")); strings.Join(got, ",") != strings.Join(wantAdd, ",") {
				t.Errorf("%s/%s: capabilities.add = %v, want %v", w.Key, name, got, wantAdd)
			}
			if p6t09At(sc, "seccompProfile", "type") != "RuntimeDefault" {
				t.Errorf("%s/%s: seccompProfile.type is not RuntimeDefault", w.Key, name)
			}
			for _, res := range []string{"requests", "limits"} {
				for _, k := range []string{"cpu", "memory"} {
					if p6t09At(c, "resources", res, k) == nil {
						t.Errorf("%s/%s: resources.%s.%s is missing", w.Key, name, res, k)
					}
				}
			}
			image, _ := c["image"].(string)
			if !p6t09Tagged(image) {
				t.Errorf("%s/%s: image %q must carry a fixed version tag (never latest, never untagged)", w.Key, name, image)
			}
			if c["imagePullPolicy"] == "Always" && !strings.Contains(image, "@sha256:") {
				t.Errorf("%s/%s: imagePullPolicy Always on a tag that can move", w.Key, name)
			}
		}
	}
}

func p6t09Contains(l []string, s string) bool {
	for _, e := range l {
		if e == s {
			return true
		}
	}
	return false
}

// p6t09Tagged: registry/name:tag[@digest] with a tag that is neither "latest" nor empty.
func p6t09Tagged(image string) bool {
	ref, _, _ := strings.Cut(image, "@")
	i := strings.LastIndex(ref, ":")
	if i < 0 || strings.Contains(ref[i:], "/") {
		return false
	}
	tag := ref[i+1:]
	return tag != "" && tag != "latest" && regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`).MatchString(tag)
}

func TestP6T09HostNetworkOnlyOnCoturn(t *testing.T) {
	for _, w := range p6t09Workloads(t) {
		hn := w.Pod["hostNetwork"] == true
		if want := w.Key == "DaemonSet/coturn"; hn != want {
			t.Errorf("%s: hostNetwork = %v, want %v", w.Key, hn, want)
		}
	}
	d := p6t09Doc(t, "DaemonSet/coturn")
	if p6t09At(d, "spec", "template", "spec", "dnsPolicy") != "ClusterFirstWithHostNet" {
		t.Error("coturn: with hostNetwork the dnsPolicy must be ClusterFirstWithHostNet")
	}
	if p6t09At(d, "spec", "template", "spec", "nodeSelector", "aedes/turn") != "true" {
		t.Error("coturn: the DaemonSet must be limited to the nodes labelled aedes/turn=true (it binds a UDP range on the node)")
	}
}

// The server runs as ONE process: a room lives in one process ([01] OQ-1).
func TestP6T09AedesIsASingleReplicaWithProbesAndGrace(t *testing.T) {
	d := p6t09Doc(t, "Deployment/aedes")
	if r := p6t09At(d, "spec", "replicas"); r != 1 {
		t.Errorf("replicas = %v, want 1: two pods would split a room", r)
	}
	if s := p6t09At(d, "spec", "strategy", "type"); s != "Recreate" {
		t.Errorf("strategy = %v, want Recreate: a rolling update runs two copies at once (and splits the rooms)", s)
	}
	if g := p6t09At(d, "spec", "template", "spec", "terminationGracePeriodSeconds"); g != 15 {
		t.Errorf("terminationGracePeriodSeconds = %v, want 15", g)
	}
	c := p6t09Container(t, "Deployment/aedes")
	port := p6t09NamedPort(t, c, "http")
	if port != 3000 {
		t.Errorf("containerPort http = %d, want 3000 (server.listen)", port)
	}
	for probe, path := range map[string]string{"startupProbe": "/healthz", "livenessProbe": "/healthz", "readinessProbe": "/readyz"} {
		if got := p6t09At(c, probe, "httpGet", "path"); got != path {
			t.Errorf("%s path = %v, want %s", probe, got, path)
		}
		if got := p6t09At(c, probe, "httpGet", "port"); got != "http" {
			t.Errorf("%s port = %v, want the named port http", probe, got)
		}
	}
	// GOMEMLIMIT stays under the memory limit, or the runtime never reacts before the OOM killer.
	var gomem string
	for _, e := range p6t09List(c["env"]) {
		if e["name"] == "GOMEMLIMIT" {
			gomem, _ = e["value"].(string)
		}
	}
	limit, _ := p6t09At(c, "resources", "limits", "memory").(string)
	if g, l := p6t09Bytes(t, gomem), p6t09Bytes(t, limit); g <= 0 || g >= l {
		t.Errorf("GOMEMLIMIT = %q (%d), memory limit = %q (%d): want 0 < GOMEMLIMIT < limit", gomem, g, limit, l)
	}
	// The PodDisruptionBudget is documented, not applied: a PDB on a single replica blocks every drain.
	if !strings.Contains(p6t09Read(t, "deployment.yaml"), "PodDisruptionBudget") {
		t.Error("deployment.yaml must document the PodDisruptionBudget decision")
	}
	for key := range p6t09Docs(t) {
		if strings.HasPrefix(key, "PodDisruptionBudget/") || strings.HasPrefix(key, "HorizontalPodAutoscaler/") {
			t.Errorf("%s must not be applied: a single process cannot be replicated or protected by a budget", key)
		}
	}
}

func p6t09NamedPort(t *testing.T, c map[string]any, name string) int {
	t.Helper()
	for _, p := range p6t09List(c["ports"]) {
		if p["name"] == name {
			n, _ := p["containerPort"].(int)
			return n
		}
	}
	t.Fatalf("container has no port named %s", name)
	return 0
}

func p6t09Bytes(t *testing.T, s string) int64 {
	t.Helper()
	m := regexp.MustCompile(`^([0-9]+)(Ki|Mi|Gi)(B?)$`).FindStringSubmatch(s)
	if m == nil {
		t.Fatalf("unsupported quantity %q", s)
	}
	n, _ := strconv.ParseInt(m[1], 10, 64)
	return n << map[string]int{"Ki": 10, "Mi": 20, "Gi": 30}[m[2]]
}

// Secrets reach the containers as read-only files of a Secret volume, readable by the group only.
func TestP6T09SecretsAreMountedFiles(t *testing.T) {
	for _, w := range p6t09Workloads(t) {
		secretVols := map[string]map[string]any{}
		for _, v := range p6t09List(w.Pod["volumes"]) {
			if s, ok := v["secret"].(map[string]any); ok {
				name, _ := v["name"].(string)
				secretVols[name] = s
				// One Secret per namespace: coturn gets the TURN secret only, never the root secret of the server.
				wantSecret, wantKeys := "aedes-secrets", "auth-secret,turn-secret"
				if w.Key == "DaemonSet/coturn" {
					wantSecret, wantKeys = "aedes-turn-secret", "turn-secret"
				}
				if s["secretName"] != wantSecret {
					t.Errorf("%s: volume %s uses secret %v, want %s", w.Key, name, s["secretName"], wantSecret)
				}
				var keys []string
				for _, it := range p6t09List(s["items"]) {
					keys = append(keys, it["key"].(string))
				}
				if strings.Join(keys, ",") != wantKeys {
					t.Errorf("%s: secret volume %s mounts keys %v, want %s", w.Key, name, keys, wantKeys)
				}
				mode, _ := s["defaultMode"].(int)
				if mode == 0 || mode&0o007 != 0 || mode&0o222 != 0 {
					t.Errorf("%s: secret volume %s defaultMode = %#o, want read-only for owner/group, nothing for others", w.Key, name, mode)
				}
				if len(p6t09List(s["items"])) == 0 {
					t.Errorf("%s: secret volume %s mounts every key: list the items it needs", w.Key, name)
				}
			}
		}
		if len(secretVols) != 1 {
			t.Errorf("%s: %d secret volumes, want 1", w.Key, len(secretVols))
		}
		for _, c := range p6t09List(w.Pod["containers"]) {
			for _, m := range p6t09List(c["volumeMounts"]) {
				if _, ok := secretVols[m["name"].(string)]; ok && m["readOnly"] != true {
					t.Errorf("%s: secret mount %v is writable", w.Key, m["name"])
				}
			}
		}
	}
	// aedes: every *_FILE variable points into the mounted secret volume, at a file of the Secret's items.
	c := p6t09Container(t, "Deployment/aedes")
	mountPath := ""
	for _, m := range p6t09List(c["volumeMounts"]) {
		if m["name"] == "secrets" {
			mountPath, _ = m["mountPath"].(string)
		}
	}
	if mountPath == "" {
		t.Fatal("aedes: no volumeMount named secrets")
	}
	seen := map[string]bool{}
	for _, e := range p6t09List(c["env"]) {
		name, _ := e["name"].(string)
		if !strings.HasSuffix(name, "_FILE") {
			continue
		}
		v, _ := e["value"].(string)
		if filepath.Dir(v) != mountPath {
			t.Errorf("%s = %q: not a file of the secret mount %s", name, v, mountPath)
		}
		seen[name] = true
	}
	for _, want := range []string{"AEDES_AUTH_SECRET_FILE", "AEDES_TURN_SECRET_FILE"} {
		if !seen[want] {
			t.Errorf("aedes does not set %s", want)
		}
	}
}

// The ConfigMap of the server is a valid configuration for the real loader, with the environment of the Deployment.
func TestP6T09ServerConfigLoadsWithTheDeploymentEnvironment(t *testing.T) {
	cm := p6t09Doc(t, "ConfigMap/aedes-config")
	raw, _ := p6t09At(cm, "data", "config.yaml").(string)
	if raw == "" {
		t.Fatal("ConfigMap aedes-config has no config.yaml")
	}
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(cfgPath, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	c := p6t09Container(t, "Deployment/aedes")
	// The secret files: the paths of the Deployment, redirected into the temporary directory.
	var env []string
	for _, e := range p6t09List(c["env"]) {
		name, _ := e["name"].(string)
		val, _ := e["value"].(string)
		if !strings.HasPrefix(name, "AEDES_") || name == "AEDES_CONFIG" {
			continue
		}
		if strings.HasSuffix(name, "_FILE") {
			f := filepath.Join(dir, filepath.Base(val))
			if err := os.WriteFile(f, []byte(p6t02RandomHex(t)+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			val = f
		}
		env = append(env, name+"="+val)
	}
	if v := p6t09EnvValue(c, "AEDES_CONFIG"); v != "/etc/aedes/config.yaml" {
		t.Errorf("AEDES_CONFIG = %q, want the path the configMap volume is mounted at", v)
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
	if len(cfg.HTTP.IPAllow) != 0 {
		t.Errorf("http.ip_allow = %v: the kubelet probes from the node address and would get 403", cfg.HTTP.IPAllow)
	}
	if len(cfg.Server.TrustedProxies) == 0 {
		t.Error("server.trusted_proxies is empty: every client would look like the ingress controller")
	}
	p6t09CheckTrustedProxies(t, cfg.Server.TrustedProxies)
	grace := p6t09At(p6t09Doc(t, "Deployment/aedes"), "spec", "template", "spec", "terminationGracePeriodSeconds").(int)
	if sd := cfg.Server.ShutdownTimeout.Std().Seconds(); sd <= 0 || int(sd) >= grace {
		t.Errorf("server.shutdown_timeout = %vs, terminationGracePeriodSeconds = %d: the shutdown must end before SIGKILL", sd, grace)
	}
	if cfg.Server.Listen != ":3000" {
		t.Errorf("server.listen = %q, want :3000 (containerPort)", cfg.Server.Listen)
	}
	// The public URL is the https URL of the Ingress.
	pub, err := url.Parse(cfg.Server.PublicURL)
	if err != nil || pub.Scheme != "https" {
		t.Fatalf("server.public_url = %q, want an https URL", cfg.Server.PublicURL)
	}
	ing := p6t09Doc(t, "Ingress/aedes")
	if host := p6t09At(ing, "spec", "rules", 0, "host"); host != pub.Host {
		t.Errorf("ingress host = %v, server.public_url host = %s", host, pub.Host)
	}
	if hosts := p6t09Strs(p6t09At(ing, "spec", "tls", 0, "hosts")); len(hosts) != 1 || hosts[0] != pub.Host {
		t.Errorf("ingress tls hosts = %v, want [%s]", hosts, pub.Host)
	}
	// The TURN URL points at the port coturn binds on the node.
	listen := p6t02Directives(p6t02Read(t, "docker/coturn/turnserver.conf"))["listening-port"]
	co := p6t09Container(t, "DaemonSet/coturn")
	hostPorts := map[string]int{}
	for _, p := range p6t09List(co["ports"]) {
		hp, _ := p["hostPort"].(int)
		cp, _ := p["containerPort"].(int)
		if hp != cp {
			t.Errorf("coturn port %v: hostPort %d != containerPort %d (required with hostNetwork)", p["name"], hp, cp)
		}
		hostPorts[p["protocol"].(string)] = hp
	}
	if len(cfg.TURN.TURNURLs) != 1 || len(listen) != 1 || !strings.HasSuffix(cfg.TURN.TURNURLs[0], ":"+listen[0]) ||
		strconv.Itoa(hostPorts["UDP"]) != listen[0] || strconv.Itoa(hostPorts["TCP"]) != listen[0] {
		t.Errorf("turn_urls = %v, coturn listening-port = %v, hostPorts = %v", cfg.TURN.TURNURLs, listen, hostPorts)
	}
	if !strings.HasPrefix(cfg.TURN.TURNURLs[0], "turn:") {
		t.Errorf("turn_urls = %v: the coturn configuration has no TLS (no-tls), so only turn: works", cfg.TURN.TURNURLs)
	}
}

func p6t09EnvValue(c map[string]any, name string) string {
	for _, e := range p6t09List(c["env"]) {
		if e["name"] == name {
			s, _ := e["value"].(string)
			return s
		}
	}
	return ""
}

// The coturn ConfigMap is the committed compose configuration, byte for byte: denied-peer-ip is the third copy of the
// SSRF policy and a second hand-maintained list would drift.
func TestP6T09CoturnConfigIsTheComposeConfiguration(t *testing.T) {
	cm := p6t09Doc(t, "ConfigMap/aedes-turn-config")
	got, _ := p6t09At(cm, "data", "turnserver.conf").(string)
	want := p6t02Read(t, "docker/coturn/turnserver.conf")
	if got != want {
		t.Errorf("ConfigMap aedes-turn-config differs from docker/coturn/turnserver.conf: re-copy the file (indent by 4 spaces)")
	}
	d := p6t02Directives(got)
	if len(d["denied-peer-ip"]) < 10 {
		t.Errorf("denied-peer-ip has %d rules", len(d["denied-peer-ip"]))
	}
	for _, never := range []string{"static-auth-secret", "user", "allow-loopback-peers", "allowed-peer-ip", "cli-password", "no-auth", "web-admin"} {
		if _, ok := d[never]; ok {
			t.Errorf("the coturn ConfigMap must not set %s", never)
		}
	}
	// Same image as the compose file (tag and digest).
	compose := p6t02Services(t)["coturn"]["image"].(string)
	if img := p6t09Container(t, "DaemonSet/coturn")["image"]; img != compose || !strings.Contains(compose, "@sha256:") {
		t.Errorf("coturn image = %v, compose = %v: want the same tag@digest", img, compose)
	}
	// The container mounts it where coturn.conf is read.
	co := p6t09Container(t, "DaemonSet/coturn")
	var mounted bool
	for _, m := range p6t09List(co["volumeMounts"]) {
		mounted = mounted || (m["name"] == "config" && m["mountPath"] == "/etc/coturn" && m["readOnly"] == true)
	}
	if !mounted {
		t.Error("coturn: the configuration must be mounted read-only at /etc/coturn")
	}
	// The rendered configuration (it holds the secret) lives on a memory-backed volume.
	for _, v := range p6t09List(p6t09At(p6t09Doc(t, "DaemonSet/coturn"), "spec", "template", "spec", "volumes")) {
		if v["name"] == "run" && p6t09At(v, "emptyDir", "medium") != "Memory" {
			t.Error("coturn: the volume that holds the rendered configuration must be emptyDir medium Memory")
		}
	}
}

// The entrypoint of the coturn container renders the final configuration from the Secret file; run it without Kubernetes.
func TestP6T09CoturnEntrypointRendersTheConfiguration(t *testing.T) {
	co := p6t09Container(t, "DaemonSet/coturn")
	cmd := p6t09Strs(co["command"])
	if len(cmd) != 3 || cmd[0] != "/bin/sh" || cmd[1] != "-c" {
		t.Fatalf("command = %q", cmd)
	}
	dir := t.TempDir()
	base := filepath.Join(repoRoot(t), "docker", "coturn", "turnserver.conf")
	out := filepath.Join(dir, "turnserver.conf")
	secretFile := filepath.Join(dir, "turn-secret")
	script := cmd[2]
	for from, to := range map[string]string{
		"/etc/coturn/turnserver.conf":   base,
		"/run/coturn/turnserver.conf":   out,
		"/run/secrets/turn/turn-secret": secretFile,
		`exec turnserver -c "$conf"`:    `echo started`,
	} {
		if !strings.Contains(script, from) {
			t.Fatalf("the entrypoint no longer contains %q", from)
		}
		script = strings.ReplaceAll(script, from, to)
	}
	run := func(secret string, env ...string) (string, error) {
		_ = os.Remove(out)
		if err := os.WriteFile(secretFile, []byte(secret), 0o600); err != nil {
			t.Fatal(err)
		}
		c := exec.Command("/bin/sh", "-c", script) // #nosec G204 -- the script is the committed manifest's command
		c.Env = append([]string{"PATH=" + os.Getenv("PATH")}, env...)
		var buf bytes.Buffer
		c.Stdout, c.Stderr = &buf, &buf
		err := c.Run()
		return buf.String(), err
	}
	ports := []string{"TURN_MIN_PORT=49152", "TURN_MAX_PORT=65535"}
	for _, short := range []string{"", "\n", "tooshort\n", strings.Repeat("x", 31)} {
		msg, err := run(short, ports...)
		if err == nil || !strings.Contains(msg, "turn-secret") || strings.Contains(msg, "started") {
			t.Errorf("secret %q: want a refusal naming the secret key, got err=%v output=%q", short, err, msg)
		}
		if _, statErr := os.Stat(out); statErr == nil {
			// The configuration is only rendered after the check.
			t.Errorf("secret %q: a configuration was rendered anyway", short)
		}
	}
	secret := strings.Repeat("0123456789abcdef", 2) + "#$&|/"
	msg, err := run(secret+"\n", "TURN_MIN_PORT=49160", "TURN_MAX_PORT=49359", "TURN_EXTERNAL_IP=203.0.113.9", "TURN_ALLOWED_PEER_IP=192.168.1.10")
	if err != nil || !strings.Contains(msg, "started") {
		t.Fatalf("entrypoint: %v %q", err, msg)
	}
	if strings.Contains(msg, secret) {
		t.Error("the entrypoint printed the secret")
	}
	if fi, err := os.Stat(out); err != nil || fi.Mode().Perm()&0o077 != 0 {
		t.Errorf("rendered configuration: err=%v mode=%v, want no access for group/others", err, fi)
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
	if _, err := run(secret, append(ports, "TURN_EXTERNAL_IP=", "TURN_ALLOWED_PEER_IP=")...); err != nil {
		t.Fatal(err)
	}
	rendered, _ = os.ReadFile(out) // #nosec G304 -- temporary file of this test
	d = p6t02Directives(string(rendered))
	for _, k := range []string{"external-ip", "allowed-peer-ip"} {
		if _, ok := d[k]; ok {
			t.Errorf("%s rendered although its variable is empty", k)
		}
	}
	// The variables of the script exist in the container and come from the settings ConfigMap, whose keys exist.
	settings := p6t09Doc(t, "ConfigMap/aedes-turn-settings")
	for _, e := range p6t09List(co["env"]) {
		ref, _ := p6t09At(e, "valueFrom", "configMapKeyRef").(map[string]any)
		if ref == nil {
			t.Errorf("coturn env %v is not from the settings ConfigMap", e["name"])
			continue
		}
		if ref["name"] != "aedes-turn-settings" || p6t09At(settings, "data", ref["key"].(string)) == nil {
			t.Errorf("coturn env %v: ConfigMap key %v does not exist", e["name"], ref)
		}
	}
}

func TestP6T09ServiceAndIngressRouteToTheServer(t *testing.T) {
	dep := p6t09Doc(t, "Deployment/aedes")
	labels, _ := p6t09At(dep, "spec", "template", "metadata", "labels").(map[string]any)
	svc := p6t09Doc(t, "Service/aedes")
	sel, _ := p6t09At(svc, "spec", "selector").(map[string]any)
	if len(sel) == 0 {
		t.Fatal("the Service has no selector")
	}
	for k, v := range sel {
		if labels[k] != v {
			t.Errorf("Service selector %s=%v does not match the pod labels %v", k, v, labels)
		}
	}
	if p6t09At(svc, "spec", "type") != "ClusterIP" {
		t.Errorf("Service type = %v: the way in from outside is the Ingress", p6t09At(svc, "spec", "type"))
	}
	if p6t09At(svc, "spec", "sessionAffinity") != nil && p6t09At(svc, "spec", "sessionAffinity") != "None" {
		t.Error("sessionAffinity cannot give room-to-process routing: leave it off")
	}
	if p6t09At(svc, "spec", "ports", 0, "targetPort") != "http" {
		t.Errorf("Service targetPort = %v, want the named container port http", p6t09At(svc, "spec", "ports", 0, "targetPort"))
	}
	ing := p6t09Doc(t, "Ingress/aedes")
	if p6t09At(ing, "spec", "rules", 0, "http", "paths", 0, "backend", "service", "name") != "aedes" ||
		p6t09At(ing, "spec", "rules", 0, "http", "paths", 0, "backend", "service", "port", "name") != "http" {
		t.Error("the Ingress backend is not the port http of the Service aedes")
	}
	if p := p6t09At(ing, "spec", "rules", 0, "http", "paths", 0, "path"); p != "/" || p6t09At(ing, "spec", "rules", 0, "http", "paths", 0, "pathType") != "Prefix" {
		t.Errorf("ingress path = %v: one Prefix rule on / covers the app, /api/v1 and /ws", p)
	}
	if p6t09At(ing, "spec", "tls", 0, "secretName") == nil {
		t.Error("the Ingress has no TLS secret: WebRTC needs https")
	}
	// WebSocket (/ws) and SSE (/api/v1/ai/*) need long timeouts, no response buffering and room for the audio upload.
	ann, _ := p6t09At(ing, "metadata", "annotations").(map[string]any)
	for _, k := range []string{"nginx.ingress.kubernetes.io/proxy-read-timeout", "nginx.ingress.kubernetes.io/proxy-send-timeout"} {
		if n, _ := strconv.Atoi(ann[k].(string)); n < 600 {
			t.Errorf("%s = %v, want >= 600 seconds", k, ann[k])
		}
	}
	if ann["nginx.ingress.kubernetes.io/proxy-buffering"] != "off" {
		t.Error("proxy-buffering must be off: the AI gateway streams Server-Sent Events")
	}
	body := regexp.MustCompile(`^([0-9]+)m$`).FindStringSubmatch(ann["nginx.ingress.kubernetes.io/proxy-body-size"].(string))
	if body == nil {
		t.Fatalf("proxy-body-size = %v, want a size in m", ann["nginx.ingress.kubernetes.io/proxy-body-size"])
	}
	if n, _ := strconv.Atoi(body[1]); n < 26 {
		t.Errorf("proxy-body-size = %v, want >= 26m (audio upload up to 25 MiB)", ann["nginx.ingress.kubernetes.io/proxy-body-size"])
	}
}

// trusted_proxies holds addresses of proxies, never a range in which clients live: RealIP marks a client inside the list
// as "degraded" (refused on /ws, /login, host credentials) and lets any workload in the range choose its own address.
// Refuse whole RFC 1918 ranges and anything wider than a /16 (an IPv6 entry wider than a /56).
func p6t09ProxyRuleViolations(entries []string) []string {
	rfc1918 := []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8"), netip.MustParsePrefix("172.16.0.0/12"), netip.MustParsePrefix("192.168.0.0/16")}
	var out []string
	for _, e := range entries {
		p, err := netip.ParsePrefix(e)
		if err != nil {
			a, aerr := netip.ParseAddr(e)
			if aerr != nil {
				out = append(out, e+": not an address or CIDR")
				continue
			}
			p = netip.PrefixFrom(a, a.BitLen())
		}
		p = p.Masked()
		widest := 16
		if p.Addr().Is6() && !p.Addr().Is4In6() {
			widest = 56
		}
		if p.Bits() < widest {
			out = append(out, e+": wider than /"+strconv.Itoa(widest))
		}
		for _, r := range rfc1918 {
			if p.Bits() <= r.Bits() && p.Contains(r.Addr()) {
				out = append(out, e+": covers the whole RFC 1918 range "+r.String())
			}
		}
	}
	return out
}

func p6t09CheckTrustedProxies(t *testing.T, entries []string) {
	t.Helper()
	for _, v := range p6t09ProxyRuleViolations(entries) {
		t.Errorf("server.trusted_proxies %s: it must name the proxies (the pod addresses of the ingress controller), not a range in which clients or other workloads live", v)
	}
}

// The rule itself: what it must refuse and accept.
func TestP6T09TrustedProxiesRule(t *testing.T) {
	for _, bad := range [][]string{
		{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"}, {"10.0.0.0/8"}, {"172.16.0.0/12"}, {"192.168.0.0/16"}, {"0.0.0.0/0"}, {"10.0.0.0/15"},
		{"fd00::/8"}, {"::/0"}, {"not-an-address"},
	} {
		if len(p6t09ProxyRuleViolations(bad)) == 0 {
			t.Errorf("%v must be refused", bad)
		}
	}
	for _, ok := range [][]string{{"10.42.0.0/16"}, {"10.42.3.7"}, {"172.20.5.0/24", "10.244.0.0/17"}, {"fd00:1234:5678::/64"}} {
		if v := p6t09ProxyRuleViolations(ok); len(v) != 0 {
			t.Errorf("%v must be accepted: %v", ok, v)
		}
	}
}

// Only the ingress controller may reach the server pod.
func TestP6T09NetworkPolicyAdmitsOnlyTheIngressController(t *testing.T) {
	np := p6t09Doc(t, "NetworkPolicy/aedes-allow-ingress-controller")
	dep := p6t09Doc(t, "Deployment/aedes")
	labels, _ := p6t09At(dep, "spec", "template", "metadata", "labels").(map[string]any)
	sel, _ := p6t09At(np, "spec", "podSelector", "matchLabels").(map[string]any)
	if len(sel) == 0 {
		t.Fatal("the NetworkPolicy selects every pod of the namespace (empty podSelector)")
	}
	for k, v := range sel {
		if labels[k] != v {
			t.Errorf("podSelector %s=%v does not match the pod labels %v", k, v, labels)
		}
	}
	if !p6t09Contains(p6t09Strs(p6t09At(np, "spec", "policyTypes")), "Ingress") {
		t.Error("policyTypes does not contain Ingress: the pod would stay open to the whole cluster")
	}
	rules := p6t09List(p6t09At(np, "spec", "ingress"))
	if len(rules) != 1 {
		t.Fatalf("ingress rules = %d, want 1 (from the ingress controller namespace)", len(rules))
	}
	from := p6t09List(rules[0]["from"])
	if len(from) != 1 || from[0]["ipBlock"] != nil || from[0]["podSelector"] != nil {
		t.Fatalf("from = %v, want a single namespaceSelector", rules[0]["from"])
	}
	match, _ := p6t09At(from[0], "namespaceSelector", "matchLabels").(map[string]any)
	if ns, _ := match["kubernetes.io/metadata.name"].(string); len(match) != 1 || ns == "" || ns == "aedes" {
		t.Errorf("namespaceSelector = %v, want the name of the ingress controller namespace", match)
	}
	ports := p6t09List(rules[0]["ports"])
	if len(ports) != 1 || ports[0]["port"] != 3000 || ports[0]["protocol"] != "TCP" {
		t.Errorf("ports = %v, want TCP 3000 only", rules[0]["ports"])
	}
}
