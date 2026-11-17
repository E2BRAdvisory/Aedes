package config

// legacyButtonRows maps MiroTalk button variables to a flag of the buttons section
// ("buttons.<group>.<flag>", one of main, chat, caption, settings, remote, local, whiteboard).
//
// OWNER: P1-T18 (page helpers, /buttons). Appendix B says the SHOW_* family has 78 variables,
// one boolean flag each, but does not list their names: P1-T18 adds one row per flag here and
// nothing else needs to change (the loader, the unknown-variable WARN and the test coverage
// in TestLegacyEnvTable all follow this table). A SHOW_* variable with no row is reported at
// WARN as "no Aedes equivalent". SHOW_ACTIVE_ROOMS is not a button: it maps to
// api.show_active_rooms in legacyRules.
type legacyButtonRow struct {
	env   string // MiroTalk variable
	group string // buttons group
	flag  string // flag name inside the group
}

var legacyButtonRows = []legacyButtonRow{
	// Named in Appendix B.
	{"ENABLE_PIP", "main", "pip"},
	{"CUSTOM_NOISE_SUPPRESSION_ENABLED", "settings", "noise_suppression"},
	{"REMOTE_AUDIO_BUTTON_CLICK_ALLOWED", "remote", "audio_click_allowed"},
	{"REMOTE_VIDEO_BUTTON_CLICK_ALLOWED", "remote", "video_click_allowed"},
	// P1-T18: append the SHOW_* rows below this line.
}
