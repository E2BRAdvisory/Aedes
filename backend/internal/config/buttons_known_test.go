package config

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

func TestButtonsUnknownFlagWarns(t *testing.T) {
	tests := []struct {
		name string
		mut  func(*Config)
		want []string // warning keys, in order
	}{
		{"defaults are silent", func(*Config) {}, nil},
		{"known flags are silent", func(c *Config) {
			c.Buttons.Main = map[string]bool{"pip": false, "share_room": true}
			c.Buttons.AI = map[string]bool{"chat": true}
			c.Buttons.Remote = map[string]bool{"audio_click_allowed": false}
		}, nil},
		{"camelCase example name", func(c *Config) { c.Buttons.Main = map[string]bool{"showShareRoomBtn": true} }, []string{"buttons.main.showShareRoomBtn"}},
		{"flag known in another group", func(c *Config) { c.Buttons.Chat = map[string]bool{"kick": false} }, []string{"buttons.chat.kick"}},
		{"several, sorted", func(c *Config) {
			c.Buttons.Whiteboard = map[string]bool{"zzz": true, "draw": true, "aaa": false}
			c.Buttons.Local = map[string]bool{"nope": true}
		}, []string{"buttons.local.nope", "buttons.whiteboard.aaa", "buttons.whiteboard.zzz"}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			c := Default()
			tc.mut(c)
			_, warns := validate(c) // errors (the auth secret) are not what this test is about
			var got []string
			for _, w := range warns {
				if strings.HasPrefix(w.Key, "buttons.") {
					if w.Level != LevelWarn || !strings.Contains(w.Msg, "unknown button flag") {
						t.Errorf("warning %+v", w)
					}
					got = append(got, w.Key)
				}
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("warnings %v, want %v", got, tc.want)
			}
		})
	}
}

// The value is still kept and served: the warning is the only consequence.
func TestButtonsUnknownFlagIsKept(t *testing.T) {
	path := filepath.Join(t.TempDir(), "c.yaml")
	if err := os.WriteFile(path, []byte("buttons:\n  main: {showShareRoomBtn: false}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, warns, err := Load(path, []string{"AEDES_AUTH_SECRET=" + "9f2c61d07a3be845c1e0b7d6a2f49e35b8c0d17a6e3f5294ab07c8d1e6f3a592"})
	if err != nil {
		t.Fatal(err)
	}
	if v, ok := cfg.Buttons.Main["showShareRoomBtn"]; !ok || v {
		t.Fatalf("flag not kept: %v", cfg.Buttons.Main)
	}
	if !hasWarning(warns, LevelWarn, "buttons.main.showShareRoomBtn", "unknown button flag") {
		t.Fatalf("no warning: %v", warns)
	}
}

// Every legacy MiroTalk row must land on a flag the web app reads.
func TestLegacyButtonRowsAreKnownFlags(t *testing.T) {
	for _, r := range legacyButtonRows {
		if !slices.Contains(KnownButtonFlags[r.group], r.flag) {
			t.Errorf("%s -> buttons.%s.%s is not a known flag", r.env, r.group, r.flag)
		}
	}
}

// KnownButtonFlags mirrors BUTTON_FLAGS of the frontend; compared when the sources are present.
func TestKnownButtonFlagsMatchFrontend(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "frontend", "src", "app", "features.ts"))
	if errors.Is(err, fs.ErrNotExist) {
		t.Skip("frontend/src/app/features.ts not present")
	}
	if err != nil {
		t.Fatal(err)
	}
	// The file is there: a parse that finds nothing is a failure, not a skip.
	src := string(raw)
	start := strings.Index(src, "export const BUTTON_FLAGS = {")
	if start < 0 {
		t.Fatal("BUTTON_FLAGS not found in features.ts")
	}
	rel := strings.Index(src[start:], "} as const;")
	if rel < 0 {
		t.Fatal("end of BUTTON_FLAGS ('} as const;') not found in features.ts")
	}
	body := src[start : start+rel]
	groupRe := regexp.MustCompile(`(?s)\n  (\w+): \[(.*?)\],`)
	flagRe := regexp.MustCompile("'([a-z_]+)'")
	got := map[string][]string{}
	for _, m := range groupRe.FindAllStringSubmatch(body, -1) {
		for _, f := range flagRe.FindAllStringSubmatch(m[2], -1) {
			got[m[1]] = append(got[m[1]], f[1])
		}
	}
	if len(got) == 0 {
		t.Fatal("no group parsed from BUTTON_FLAGS")
	}
	if len(got) != len(KnownButtonFlags) {
		t.Fatalf("frontend has %d groups, backend %d", len(got), len(KnownButtonFlags))
	}
	for g, flags := range got {
		a, b := slices.Clone(flags), slices.Clone(KnownButtonFlags[g])
		slices.Sort(a)
		slices.Sort(b)
		if !slices.Equal(a, b) {
			t.Errorf("group %s: frontend %v, backend %v", g, a, b)
		}
	}
}
