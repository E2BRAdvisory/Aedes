package config

import (
	"fmt"
	"sort"
)

// KnownButtonFlags is the set of flags the web app reads, by group (buttons.<group>.<flag>, snake_case).
// It mirrors BUTTON_FLAGS of frontend/src/app/features.ts: a flag that is not here is accepted and served
// by GET /buttons and session.welcome.features, but nothing in the UI reads it, so the operator is warned
// at load. Keep the two lists identical (TestKnownButtonFlagsMatchFrontend checks it when the frontend
// sources are present).
var KnownButtonFlags = map[string][]string{
	"main": {
		"mic", "cam", "screen", "hand", "swap_camera", "more", "leave", "chat", "whiteboard", "editor",
		"recording", "network", "settings", "share_room", "fullscreen", "pip", "player", "captions", "emoji", "annotate",
	},
	"chat":    {"emoji", "gif", "markdown", "translate", "attach", "export", "clear", "private", "reactions", "edit_delete", "share_video"},
	"caption": {"start", "language", "position", "maximize", "save", "engine"},
	"settings": {
		"room", "recording", "video", "audio", "video_share", "profile", "shortcuts", "connectivity", "network", "layout",
		"styling", "room_background", "languages", "about", "noise_suppression", "virtual_background",
	},
	"remote":     {"audio_click_allowed", "video_click_allowed", "stop_screen", "kick", "ban", "player_share", "geo_request", "volume"},
	"local":      {"mirror", "privacy", "hide_me", "snapshot", "zoom", "focus"},
	"whiteboard": {"draw", "shapes", "text", "image", "undo_redo", "import", "export"},
	"ai":         {"chat", "summary", "broadcast"},
}

// buttons warns about every buttons.<group>.<flag> the web app does not know (a typo, a camelCase name
// copied from an older example, a flag of another version). The value is kept as configured.
func (v *validator) buttons(c *Config) {
	groups := map[string]map[string]bool{
		"main": c.Buttons.Main, "chat": c.Buttons.Chat, "caption": c.Buttons.Caption, "settings": c.Buttons.Settings,
		"remote": c.Buttons.Remote, "local": c.Buttons.Local, "whiteboard": c.Buttons.Whiteboard, "ai": c.Buttons.AI,
	}
	names := make([]string, 0, len(groups))
	for g := range groups {
		names = append(names, g)
	}
	sort.Strings(names)
	for _, g := range names {
		known := make(map[string]struct{}, len(KnownButtonFlags[g]))
		for _, f := range KnownButtonFlags[g] {
			known[f] = struct{}{}
		}
		flags := make([]string, 0, len(groups[g]))
		for f := range groups[g] {
			if _, ok := known[f]; !ok {
				flags = append(flags, f)
			}
		}
		sort.Strings(flags)
		for _, f := range flags {
			v.warnf(fmt.Sprintf("buttons.%s.%s", g, f), "unknown button flag: the web app ignores it (flags are snake_case; see the buttons.%s list in the documentation)", g)
		}
	}
}
