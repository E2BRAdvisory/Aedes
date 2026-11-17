package config

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"
)

func TestSecretIsRedactedEverywhere(t *testing.T) {
	const value = "super-sensitive-value"
	s := Secret(value)

	var logBuf bytes.Buffer
	slog.New(slog.NewTextHandler(&logBuf, nil)).Info("x", "k", s)
	var logJSON bytes.Buffer
	slog.New(slog.NewJSONHandler(&logJSON, nil)).Info("x", "k", s)
	asJSON, err := json.Marshal(map[string]Secret{"k": s})
	if err != nil {
		t.Fatal(err)
	}
	asYAML, err := yaml.Marshal(map[string]Secret{"k": s})
	if err != nil {
		t.Fatal(err)
	}

	renderings := map[string]string{
		"String":     s.String(),
		"%s":         fmt.Sprintf("%s|%s", s, s),
		"%v":         fmt.Sprintf("%v", s),
		"%q":         fmt.Sprintf("%q", s),
		"%x":         fmt.Sprintf("%x", s),
		"%#v":        fmt.Sprintf("%#v", s),
		"%+v struct": fmt.Sprintf("%+v", struct{ S Secret }{s}),
		"slog text":  logBuf.String(),
		"slog json":  logJSON.String(),
		"json":       string(asJSON),
		"yaml":       string(asYAML),
	}
	for name, out := range renderings {
		if strings.Contains(out, value) {
			t.Errorf("%s leaks the value: %q", name, out)
		}
		if name != "%x" && !strings.Contains(out, "[redacted]") {
			t.Errorf("%s has no [redacted] marker: %q", name, out)
		}
	}
	if s.Reveal() != value || !s.IsSet() || Secret("").IsSet() {
		t.Error("Reveal/IsSet broken")
	}
	if !s.Equal(value) || s.Equal(value+"x") || s.Equal("") || s.Equal(value[:5]) {
		t.Error("Equal broken")
	}
	if got := s.LogValue().String(); got != "[redacted]" {
		t.Errorf("LogValue = %q", got)
	}
}

func TestParseDuration(t *testing.T) {
	cases := []struct {
		in      string
		want    time.Duration
		wantErr bool
	}{
		{"12h", 12 * time.Hour, false},
		{"90s", 90 * time.Second, false},
		{"1h30m", 90 * time.Minute, false},
		{"30", 30 * time.Second, false},
		{" 45 ", 45 * time.Second, false},
		{"0", 0, false},
		{"7d", 7 * 24 * time.Hour, false},
		{"1.5d", 36 * time.Hour, false},
		{"", 0, true},
		{"soon", 0, true},
		{"12", 12 * time.Second, false},
		{"1.5", 0, true},
		{"9999999999999", 0, true},
		{"xd", 0, true},
		{"NaNd", 0, true},
	}
	for _, tc := range cases {
		t.Run(tc.in, func(t *testing.T) {
			got, err := ParseDuration(tc.in)
			if (err != nil) != tc.wantErr || (!tc.wantErr && got != tc.want) {
				t.Fatalf("ParseDuration(%q) = %v, %v", tc.in, got, err)
			}
		})
	}
}

func TestDurationYAMLForms(t *testing.T) {
	var v struct {
		A Duration `yaml:"a"`
		B Duration `yaml:"b"`
		C Duration `yaml:"c"`
	}
	if err := yaml.Unmarshal([]byte("a: 12h\nb: 30\nc: \"2d\"\n"), &v); err != nil {
		t.Fatal(err)
	}
	if v.A.Std() != 12*time.Hour || v.B.Std() != 30*time.Second || v.C.Std() != 48*time.Hour {
		t.Fatalf("%v %v %v", v.A, v.B, v.C)
	}
	if err := yaml.Unmarshal([]byte("a: [1]\n"), &v); err == nil {
		t.Fatal("a sequence is not a duration")
	}
	if err := yaml.Unmarshal([]byte("a: forever\n"), &v); err == nil {
		t.Fatal("garbage accepted")
	}
	out, err := json.Marshal(Duration(90 * time.Second))
	if err != nil || string(out) != `"1m30s"` {
		t.Fatalf("json: %s %v", out, err)
	}
}

func TestParseBool(t *testing.T) {
	for in, want := range map[string]bool{"true": true, "TRUE": true, "1": true, "yes": true, "Yes": true,
		"false": false, "0": false, "no": false, " No ": false} {
		if got, err := ParseBool(in); err != nil || got != want {
			t.Errorf("ParseBool(%q) = %v, %v", in, got, err)
		}
	}
	for _, in := range []string{"", "maybe", "2", "on"} {
		if _, err := ParseBool(in); err == nil {
			t.Errorf("ParseBool(%q) accepted", in)
		}
	}
}

func TestParseHostUsers(t *testing.T) {
	t.Run("compact", func(t *testing.T) {
		got, err := ParseHostUsers("alice:pw1:Alice A:room1|room2, bob:pw2 ;carol:pw3:Carol")
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != 3 || got[0].Username != "alice" || got[0].DisplayName != "Alice A" ||
			len(got[0].AllowedRooms) != 2 || got[1].Username != "bob" || got[1].DisplayName != "" || got[2].DisplayName != "Carol" {
			t.Fatalf("%+v", got)
		}
		if !got[0].Password.Equal("pw1") {
			t.Fatal("password lost")
		}
	})
	t.Run("json array", func(t *testing.T) {
		got, err := ParseHostUsers(`[{"username":"alice","password":"pw1","displayName":"Alice","allowedRooms":["a","b"]},{"username":"bob","password":"pw2","display_name":"B","allowed_rooms":["*"]}]`)
		if err != nil || len(got) != 2 || got[0].DisplayName != "Alice" || got[0].AllowedRooms[1] != "b" || got[1].DisplayName != "B" || got[1].AllowedRooms[0] != "*" {
			t.Fatalf("%+v %v", got, err)
		}
	})
	t.Run("json object", func(t *testing.T) {
		got, err := ParseHostUsers(`{"username":"alice","password":"pw1"}`)
		if err != nil || len(got) != 1 {
			t.Fatalf("%+v %v", got, err)
		}
	})
	t.Run("empty", func(t *testing.T) {
		if got, err := ParseHostUsers("  "); err != nil || got != nil {
			t.Fatalf("%v %v", got, err)
		}
	})
	for _, bad := range []string{"alice", "alice:", ":pw", `[{"username":"a","password":"b","extra":1}]`, `[{"username":`} {
		t.Run("bad "+bad, func(t *testing.T) {
			_, err := ParseHostUsers(bad)
			if err == nil {
				t.Fatal("accepted")
			}
			if strings.Contains(err.Error(), "alice") && strings.Contains(bad, "pw") {
				t.Fatalf("error echoes input: %v", err)
			}
		})
	}
}

func TestHostUsersYAMLForms(t *testing.T) {
	var v struct {
		U HostUsers `yaml:"u"`
	}
	if err := yaml.Unmarshal([]byte("u: \"alice:pw1,bob:pw2\"\n"), &v); err != nil || len(v.U) != 2 {
		t.Fatalf("compact string: %v %v", v.U, err)
	}
	v.U = nil
	if err := yaml.Unmarshal([]byte("u:\n  - username: alice\n    password: pw1\n    allowed_rooms: [a]\n"), &v); err != nil || len(v.U) != 1 || v.U[0].AllowedRooms[0] != "a" {
		t.Fatalf("list: %v %v", v.U, err)
	}
	if err := yaml.Unmarshal([]byte("u: [[1]]\n"), &v); err == nil {
		t.Fatal("garbage accepted")
	}
}

func TestSecretEqualNeverMatchesAnUnsetSecret(t *testing.T) {
	var unset Secret
	if unset.Equal("") {
		t.Fatal("an unset secret must not equal the empty string")
	}
	if unset.Equal("anything") {
		t.Fatal("an unset secret must not equal anything")
	}
	if !Secret("x").Equal("x") || Secret("x").Equal("") {
		t.Fatal("Equal broken for a one-byte secret")
	}
}
