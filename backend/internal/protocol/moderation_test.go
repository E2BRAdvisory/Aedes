package protocol

import "testing"

func TestPayloadsModeration(t *testing.T) {
	t02Check[ModerationMute](t, []t02Case{{"empty", `{}`, "", ""}})
	t02Check[ModerationHide](t, []t02Case{{"empty", `{}`, "", ""}})
	t02Check[ModerationStopScreen](t, []t02Case{{"empty", `{}`, "", ""}})
	t02Check[ModerationNoiseSuppression](t, []t02Case{
		{"on", `{"enabled":true}`, "", ""}, {"off", `{"enabled":false}`, "", ""}, {"not a bool", `{"enabled":"on"}`, "-", ""},
	})

	reasonRows := func(limit int) []t02Case {
		return []t02Case{
			{"no reason", `{}`, "", ""},
			{"reason", `{"reason":"spam"}`, "", ""},
			{"reason at the limit", `{"reason":"` + repeatStr("r", limit) + `"}`, "", ""},
			{"reason over the limit", `{"reason":"` + repeatStr("r", limit+1) + `"}`, "/payload/reason", ""},
			{"reason at the limit in code points", `{"reason":"` + repeatStr("\U0001F600", limit) + `"}`, "", ""},
			{"reason over the limit in code points", `{"reason":"` + repeatStr("\U0001F600", limit+1) + `"}`, "/payload/reason", ""},
			{"reason is not a string", `{"reason":5}`, "-", ""},
		}
	}
	t02Check[ModerationKick](t, reasonRows(200))
	t02Check[ModerationBan](t, reasonRows(200))
	t02Check[ModerationEjectAll](t, reasonRows(200))

	t02Check[ModerationRecordingNotice](t, []t02Case{
		{"active with text", `{"active":true,"text":"This meeting is recorded"}`, "", ""},
		{"inactive", `{"active":false}`, "", ""},
		{"text 300", `{"active":true,"text":"` + repeatStr("t", 300) + `"}`, "", ""},
		{"text 301", `{"active":true,"text":"` + repeatStr("t", 301) + `"}`, "/payload/text", ""},
		{"active not a bool", `{"active":"yes"}`, "-", ""},
	})
	t02Check[ModerationRoleSet](t, []t02Case{
		{"presenter", `{"role":"presenter"}`, "", ""},
		{"guest", `{"role":"guest"}`, "", ""},
		{"host", `{"role":"host"}`, "", ""},
		{"unknown", `{"role":"admin"}`, "/payload/role", ""},
		{"missing", `{}`, "/payload/role", ""},
	})
	t02Check[ModerationResult](t, []t02Case{
		{"affected", `{"affected":["` + t02Peer1 + `","` + t02Peer2 + `"]}`, "", ""},
		{"banned", `{"affected":["` + t02Peer1 + `"],"banned":true}`, "", ""},
		{"nobody affected", `{"affected":[]}`, "", ""},
		{"affected null", `{"affected":null}`, "/payload/affected", ""},
		{"affected missing", `{}`, "/payload/affected", ""},
		{"affected invalid id", `{"affected":["` + t02Peer1 + `","x"]}`, "/payload/affected/1", ""},
	})
}

// TestPayloadsModerationRecordingNoticeAlias: RecordingNotice is the stored form of the same payload.
func TestPayloadsModerationRecordingNoticeAlias(t *testing.T) {
	n := RecordingNotice{Active: true, Text: " recorded\u202e "}
	if err := n.Validate(NewValidator()); err != nil || n.Text != "recorded" {
		t.Errorf("Validate: text=%q err=%v", n.Text, err)
	}
}
