package api_test

import (
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// A small JSON Schema checker over the subset of OpenAPI 3.1 that [04] uses for
// the legacy endpoints: $ref, allOf, oneOf, type, required, properties, items,
// enum, pattern, min/max (length, items, value), format date-time and uri.
// Unknown keywords are ignored; extra properties are allowed unless the schema
// says additionalProperties: false.

type t17Spec struct{ doc map[string]any }

func t17LoadSpec(t *testing.T) t17Spec {
	t.Helper()
	var doc map[string]any
	if err := yaml.Unmarshal(api.OpenAPI(), &doc); err != nil {
		t.Fatalf("parse openapi.yaml: %v", err)
	}
	return t17Spec{doc}
}

func (s t17Spec) resolve(n any) any {
	for {
		m, ok := n.(map[string]any)
		if !ok {
			return n
		}
		ref, ok := m["$ref"].(string)
		if !ok {
			return n
		}
		cur := any(s.doc)
		for _, part := range strings.Split(strings.TrimPrefix(ref, "#/"), "/") {
			cm, ok := cur.(map[string]any)
			if !ok {
				return nil
			}
			cur = cm[part]
		}
		n = cur
	}
}

func (s t17Spec) schema(t *testing.T, name string) any {
	t.Helper()
	sc := s.resolve(map[string]any{"$ref": "#/components/schemas/" + name})
	if sc == nil {
		t.Fatalf("schema %s not in the spec", name)
	}
	return sc
}

// responseSchema is the schema of a response of operation (path, method, status).
func (s t17Spec) responseSchema(t *testing.T, path, method, status string) any {
	t.Helper()
	p, _ := s.doc["paths"].(map[string]any)[path].(map[string]any)
	op, _ := p[strings.ToLower(method)].(map[string]any)
	resp, _ := s.resolve(op["responses"].(map[string]any)[status]).(map[string]any)
	if resp == nil {
		t.Fatalf("%s %s %s: no such response in the spec", method, path, status)
	}
	c, _ := resp["content"].(map[string]any)
	j, _ := c["application/json"].(map[string]any)
	if j == nil {
		t.Fatalf("%s %s %s: no JSON content", method, path, status)
	}
	return j["schema"]
}

func (s t17Spec) check(sch any, v any, path string) []string {
	sch = s.resolve(sch)
	m, ok := sch.(map[string]any)
	if !ok {
		return nil
	}
	var errs []string
	fail := func(f string, a ...any) { errs = append(errs, path+": "+fmt.Sprintf(f, a...)) }
	if all, ok := m["allOf"].([]any); ok {
		for _, sub := range all {
			errs = append(errs, s.check(sub, v, path)...)
		}
	}
	if one, ok := m["oneOf"].([]any); ok {
		n := 0
		var first []string
		for _, sub := range one {
			if e := s.check(sub, v, path); len(e) == 0 {
				n++
			} else if first == nil {
				first = e
			}
		}
		if n != 1 {
			fail("matches %d of the oneOf alternatives (first mismatch: %v)", n, first)
		}
	}
	if typ, ok := m["type"].(string); ok && !t17IsType(typ, v) {
		fail("type %T is not %s", v, typ)
		return errs
	}
	if enum, ok := m["enum"].([]any); ok {
		found := false
		for _, e := range enum {
			found = found || e == v
		}
		if !found {
			fail("%v not in enum", v)
		}
	}
	switch x := v.(type) {
	case string:
		if p, ok := m["pattern"].(string); ok && !regexp.MustCompile(p).MatchString(x) {
			fail("%q does not match %s", x, p)
		}
		if n, ok := m["maxLength"].(int); ok && len([]rune(x)) > n {
			fail("longer than %d", n)
		}
		if n, ok := m["minLength"].(int); ok && len([]rune(x)) < n {
			fail("shorter than %d", n)
		}
		switch m["format"] {
		case "date-time":
			if _, err := time.Parse(time.RFC3339, x); err != nil {
				fail("%q is not a date-time", x)
			}
		case "uri":
			if u, err := url.Parse(x); err != nil || u.Scheme == "" || u.Host == "" {
				fail("%q is not an absolute uri", x)
			}
		}
	case float64:
		if n, ok := m["minimum"].(int); ok && x < float64(n) {
			fail("%v below minimum %d", x, n)
		}
	case []any:
		if n, ok := m["maxItems"].(int); ok && len(x) > n {
			fail("more than %d items", n)
		}
		for i, it := range x {
			errs = append(errs, s.check(m["items"], it, fmt.Sprintf("%s[%d]", path, i))...)
		}
	case map[string]any:
		for _, r := range t17Strings(m["required"]) {
			if _, ok := x[r]; !ok {
				fail("required property %q is missing", r)
			}
		}
		props, _ := m["properties"].(map[string]any)
		for k, pv := range x {
			if ps, ok := props[k]; ok {
				errs = append(errs, s.check(ps, pv, path+"."+k)...)
			} else if ap, ok := m["additionalProperties"]; ok {
				if b, isBool := ap.(bool); isBool && !b {
					fail("property %q not allowed", k)
				} else if !isBool {
					errs = append(errs, s.check(ap, pv, path+"."+k)...)
				}
			}
		}
	}
	return errs
}

func t17IsType(typ string, v any) bool {
	switch typ {
	case "object":
		_, ok := v.(map[string]any)
		return ok
	case "array":
		_, ok := v.([]any)
		return ok
	case "string":
		_, ok := v.(string)
		return ok
	case "boolean":
		_, ok := v.(bool)
		return ok
	case "integer":
		f, ok := v.(float64)
		return ok && f == float64(int64(f))
	case "number":
		_, ok := v.(float64)
		return ok
	}
	return true
}

func t17Strings(v any) []string {
	var out []string
	l, _ := v.([]any)
	for _, x := range l {
		if s, ok := x.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// TestV1CheckerCatchesDrift proves the checker itself: a body that violates the
// schema is reported, so the conformance test below cannot pass vacuously.
func TestV1CheckerCatchesDrift(t *testing.T) {
	s := t17LoadSpec(t)
	sc := s.schema(t, "StatsResponse")
	for name, body := range map[string]map[string]any{
		"missing field": {"success": true, "timestamp": "2026-11-16T10:00:00Z", "totalRooms": 1.0},
		"wrong type":    {"success": "yes", "timestamp": "2026-11-16T10:00:00Z", "totalRooms": 1.0, "totalPeers": 1.0},
		"bad format":    {"success": true, "timestamp": "yesterday", "totalRooms": 1.0, "totalPeers": 1.0},
		"negative":      {"success": true, "timestamp": "2026-11-16T10:00:00Z", "totalRooms": -1.0, "totalPeers": 1.0},
	} {
		if len(s.check(sc, body, "$")) == 0 {
			t.Errorf("%s: drift not detected", name)
		}
	}
	if errs := s.check(s.schema(t, "MeetingsResponse"), map[string]any{"meetings": []any{map[string]any{"roomId": "a b", "peers": []any{}}}}, "$"); len(errs) == 0 {
		t.Error("invalid room id pattern not detected through $ref")
	}
}

// TestV1ResponsesMatchOpenAPI compares what every endpoint answers with the
// schema of the embedded openapi.yaml, so a drift in either side fails.
func TestV1ResponsesMatchOpenAPI(t *testing.T) {
	s := t17LoadSpec(t)
	e := t17New(t, t17Rooms(room.RoomSummary{ID: "alpha", Members: 2}, room.RoomSummary{ID: "busy", Busy: true}),
		func(_ *t17Env, c *config.APIConfig) {})
	t17Hosts(t, true)(e, nil)
	cases := []struct {
		name, method, path, body, specPath, status string
		key                                        bool
	}{
		{"stats", "GET", "/api/v1/stats", "", "/api/v1/stats", "200", true},
		{"token", "POST", "/api/v1/token", `{"username":"alice","password":"alice-password-1","expire":"1h","rooms":["ops-1"]}`, "/api/v1/token", "200", true},
		{"meetings list", "GET", "/api/v1/meetings", "", "/api/v1/meetings", "200", true},
		{"meetings legacy-map", "GET", "/api/v1/meetings?format=legacy-map", "", "/api/v1/meetings", "200", true},
		{"meeting", "POST", "/api/v1/meeting", "", "/api/v1/meeting", "200", true},
		{"join", "POST", "/api/v1/join", `{"room":"ops-2","name":"A","avatar":false,"duration":"01:00:00","noiseSuppression":true,"token":{"username":"alice","password":"alice-password-1"}}`, "/api/v1/join", "200", true},
		{"activeRooms", "GET", "/api/v1/activeRooms", "", "/api/v1/activeRooms", "200", false},
		{"stats 401", "GET", "/api/v1/stats", "", "/api/v1/stats", "401", false},
		{"token 400", "POST", "/api/v1/token", `{`, "/api/v1/token", "400", true},
		{"token 422", "POST", "/api/v1/token", `{"username":"alice","password":"alice-password-1","expire":"zz"}`, "/api/v1/token", "422", true},
		{"join 400", "POST", "/api/v1/join", `{"room":"api"}`, "/api/v1/join", "400", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := e.do(c.method, c.path, c.body, c.key)
			if fmt.Sprint(w.Code) != c.status {
				t.Fatalf("status %d, want %s: %s", w.Code, c.status, w.Body.String())
			}
			if !strings.HasPrefix(w.Header().Get("Content-Type"), "application/json") {
				t.Errorf("content type %q", w.Header().Get("Content-Type"))
			}
			sc := s.responseSchema(t, c.specPath, c.method, c.status)
			for _, msg := range s.check(sc, w.json(t), "$") {
				t.Error(msg)
			}
		})
	}
	// 403 (disabled) and 429-free error shapes use the LegacyError schema.
	e2 := t17New(t, func(_ *t17Env, c *config.APIConfig) { c.Disabled = []string{"meetings"} })
	w := e2.do("GET", "/api/v1/meetings", "", true)
	for _, msg := range s.check(s.schema(t, "LegacyError"), w.json(t), "$") {
		t.Error(msg)
	}
}
