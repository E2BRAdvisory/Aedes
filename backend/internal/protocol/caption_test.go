package protocol

import (
	"encoding/json"
	"errors"
	"testing"
)

func TestPayloadsCaptionRequestStart(t *testing.T) {
	t02Check[CaptionRequestStart](t, []t02Case{
		{"webspeech", `{"language":"it-IT","engine":"webspeech"}`, "", ""},
		{"whisper", `{"language":"en","engine":"whisper"}`, "", ""},
		{"language with script and region", `{"language":"zh-Hant-TW","engine":"webspeech"}`, "", ""},
		{"language empty", `{"language":"","engine":"webspeech"}`, "/payload/language", ""},
		{"language missing", `{"engine":"webspeech"}`, "/payload/language", ""},
		{"language underscore", `{"language":"it_IT","engine":"webspeech"}`, "/payload/language", ""},
		{"language one letter", `{"language":"i","engine":"webspeech"}`, "/payload/language", ""},
		{"language 36 bytes", `{"language":"en-` + t02Repeat("a", 8) + `-` + t02Repeat("b", 8) + `-` + t02Repeat("c", 8) + `-abcdef","engine":"webspeech"}`, "/payload/language", ""},
		{"language with markup", `{"language":"<b>","engine":"webspeech"}`, "/payload/language", ""},
		{"engine unknown", `{"language":"it","engine":"cloud"}`, "/payload/engine", ""},
		{"engine missing", `{"language":"it"}`, "/payload/engine", ""},
		{"engine wrong case", `{"language":"it","engine":"Whisper"}`, "/payload/engine", ""},
	})
	t02Check[CaptionStop](t, []t02Case{{"empty", `{}`, "", ""}})
	t02Check[CaptionConsent](t, []t02Case{
		{"accepted", `{"accepted":true}`, "", ""}, {"declined", `{"accepted":false}`, "", ""}, {"not a bool", `{"accepted":"y"}`, "-", ""},
	})
}

func TestPayloadsCaptionSpeechBody(t *testing.T) {
	b := SpeechBody{Text: "buongiorno a tutti", Final: true, Lang: "it-IT", At: 1794825600123}
	t02Check[SpeechBody](t, []t02Case{
		{"valid", t02Mut(t, b), "", ""},
		{"interim without lang", t02Mut(t, b, "final", false, "lang", t02Del{}), "", ""},
		{"text empty", t02Mut(t, b, "text", ""), "/payload/text", ""},
		{"text whitespace only", t02Mut(t, b, "text", " \n "), "/payload/text", ""},
		{"text 1000", t02Mut(t, b, "text", t02Repeat("t", 1000)), "", ""},
		{"text 1001", t02Mut(t, b, "text", t02Repeat("t", 1001)), "/payload/text", ""},
		{"text 1000 astral code points", t02Mut(t, b, "text", t02Repeat("\U0001F600", 1000)), "", ""},
		{"text 1001 astral code points", t02Mut(t, b, "text", t02Repeat("\U0001F600", 1001)), "/payload/text", ""},
		{"text multi-line", t02Mut(t, b, "text", "a\nb"), "", ""},
		{"lang invalid", t02Mut(t, b, "lang", "it_IT"), "/payload/lang", ""},
		{"at negative", t02Mut(t, b, "at", -1), "/payload/at", ""},
		{"at zero", t02Mut(t, b, "at", 0), "", ""},
	})
}

func TestPayloadsCaptionRelay(t *testing.T) {
	plain, _ := json.Marshal(SpeechBody{Text: "hello", Final: true, At: 1794825600123})
	r := CaptionRelay{Body: plain}
	t02Check[CaptionRelay](t, []t02Case{
		{"valid plaintext", t02Mut(t, r), "", ""},
		{"valid sealed", t02Mut(t, r, "body", json.RawMessage(t02SealedRaw(t, 40))), "", ""},
		{"body missing", `{}`, "/payload/body", ""},
		{"body is a string", t02Mut(t, r, "body", "hello"), "/payload/body", ""},
		{"plaintext text empty", t02Mut(t, r, "body.text", ""), "/payload/body/text", ""},
		{"plaintext text 1001", t02Mut(t, r, "body.text", t02Repeat("t", 1001)), "/payload/body/text", ""},
		{"plaintext lang invalid", t02Mut(t, r, "body.lang", "x"), "/payload/body/lang", ""},
		{"sealed with a foreign cipher", t02Mut(t, r, "body", map[string]string{"enc": "A128GCM", "iv": sealedFixture(12, 1).IV, "ct": t02Repeat("A", 40)}), "/payload/body", ""},
		{"sealed with a short ciphertext", t02Mut(t, r, "body", map[string]string{"enc": "A256GCM", "iv": sealedFixture(12, 1).IV, "ct": "AAAA"}), "/payload/body", ""},
	})

	// 8 KiB limit, as transmitted.
	n := 0
	for ; len(t02SealedRaw(t, n+4)) <= CaptionRelayBodyMaxBytes; n += 4 {
	}
	if err := (&CaptionRelay{Body: t02SealedRaw(t, n)}).Validate(NewValidator()); err != nil {
		t.Errorf("sealed body at the limit rejected: %v", err)
	}
	err := (&CaptionRelay{Body: t02SealedRaw(t, n+4)}).Validate(NewValidator())
	var ce *CodedError
	if !errors.As(err, &ce) || ce.Code != CodeProtocolTooLarge || ce.Field != "/payload/body" {
		t.Errorf("sealed body over 8 KiB: %v, want protocol.too_large at /payload/body", err)
	}

	// Canonical re-encoding of a plaintext body.
	c := CaptionRelay{Body: json.RawMessage(`{"text":" hi\u202e ","final":false,"at":5,"x":1}`)}
	if err := c.Validate(NewValidator()); err != nil || string(c.Body) != `{"text":"hi","final":false,"at":5}` {
		t.Errorf("canonical body = %s, err=%v", c.Body, err)
	}
}

func TestPayloadsCaptionState(t *testing.T) {
	s := CaptionState{Active: true, Language: "it-IT", Engine: CaptionEngineWebSpeech, RequestedBy: t02Peer1}
	t02Check[CaptionState](t, []t02Case{
		{"valid", t02Mut(t, s), "", ""},
		{"inactive with blanks", `{"active":false,"language":"","engine":"","requestedBy":""}`, "", ""},
		{"inactive with values", t02Mut(t, s, "active", false), "", ""},
		{"language invalid", t02Mut(t, s, "language", "it_IT"), "/payload/language", ""},
		{"engine unknown", t02Mut(t, s, "engine", "x"), "/payload/engine", ""},
		{"requester invalid", t02Mut(t, s, "requestedBy", "x"), "/payload/requestedBy", ""},
		{"inactive with a bad engine", t02Mut(t, s, "active", false, "engine", "x"), "/payload/engine", ""},
	})
}

// TestPayloadsCaptionStateInvariants: rules that 02 does not write down are checked by CheckInvariants, not by Validate.
func TestPayloadsCaptionStateInvariants(t *testing.T) {
	s := CaptionState{Active: true, Language: "it-IT", Engine: CaptionEngineWebSpeech, RequestedBy: t02Peer1}
	t02CheckInv[CaptionState](t, []t02Case{
		{"valid", t02Mut(t, s), "", ""},
		{"inactive with blanks", `{"active":false}`, "", ""},
		{"active without language", t02Mut(t, s, "language", ""), "/payload/language", ""},
		{"active without engine", t02Mut(t, s, "engine", ""), "/payload/engine", ""},
		{"active without requester", t02Mut(t, s, "requestedBy", ""), "/payload/requestedBy", ""},
	})
}
