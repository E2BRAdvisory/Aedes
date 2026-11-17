package protocol

import (
	"encoding/json"
	"errors"
	"math"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// FuzzValidatePayload decodes arbitrary bytes into the payload struct of the row
// selected by a number (so that every execution hits a row) and validates it. It must never panic, must report failures
// as registry-coded errors with a short JSON pointer, and a payload that
// validated must keep validating (normalisation is idempotent) and re-encode.
//
// A row may add a post-condition (t03RowPost): it runs on every payload that
// validated; the whiteboard row uses it to check that the sanitised object holds
// no reserved key, no unsafe source, no loadable URL and no out-of-range number,
// and that validating the output again changes nothing.
//
// To cover another payload add one row to t03FuzzRows: t03Row for a struct whose
// Validate has the usual signature, t03RowFn when the rule to run is another
// method (draft, restore, a configured limit). maxBytes is the envelope limit
// of the type; larger input is skipped as the router would reject it first.

// t03FuzzRow is one payload type of the fuzz table.
type t03FuzzRow struct {
	typ      string
	goType   string // name of the payload struct the row decodes into
	maxBytes int
	seeds    []string // valid payloads; they are checked to decode and to validate
	run      func(raw []byte) error
	decode   func(raw []byte) error // the decoding step alone: a seed must pass it, the fuzz run tolerates its failure
}

// t03RowFn builds a row that decodes into a T and validates with validate.
func t03RowFn[T any](typ string, maxBytes int, validate func(*T, *Validator) error, seeds ...string) t03FuzzRow {
	return t03RowPost(typ, maxBytes, validate, nil, seeds...)
}

// t03RowPost is t03RowFn with a post-condition checked on every payload that validated.
func t03RowPost[T any](typ string, maxBytes int, validate func(*T, *Validator) error, post func(*T) error, seeds ...string) t03FuzzRow {
	return t03FuzzRow{typ: typ, goType: reflect.TypeFor[T]().Name(), maxBytes: maxBytes, seeds: seeds, decode: func(raw []byte) error {
		var p T
		return json.Unmarshal(raw, &p)
	}, run: func(raw []byte) error {
		var p T
		if json.Unmarshal(raw, &p) != nil {
			return nil // shape errors belong to the decoder, not to the validators
		}
		if err := validate(&p, NewValidator()); err != nil {
			return err
		}
		if err := validate(&p, NewValidator()); err != nil {
			return errors.New("validated payload stopped validating: " + err.Error())
		}
		if _, err := json.Marshal(&p); err != nil {
			return errors.New("validated payload does not re-encode: " + err.Error())
		}
		if post != nil {
			if err := post(&p); err != nil {
				return &t03PostError{err}
			}
		}
		return nil
	}}
}

// t03PostError marks a failed post-condition, which is a test failure and not a validation error.
type t03PostError struct{ error }

// t03Row builds a row for a struct with a Validate(*Validator) error method.
func t03Row[T any, P interface {
	*T
	Validate(*Validator) error
}](typ string, maxBytes int, seeds ...string) t03FuzzRow {
	return t03RowFn(typ, maxBytes, func(p *T, v *Validator) error { return P(p).Validate(v) }, seeds...)
}

const (
	t03Default = DefaultMessageMaxBytes
	t03Wb      = WbUpsertEnvelopeMaxBytes
	// t03EnvelopeSlack is the room that a row gives the envelope around a body
	// whose own limit is smaller than the default envelope limit.
	t03EnvelopeSlack = 1 << 10
)

var t03FuzzRows = func() []t03FuzzRow {
	own, peer, rid, tid := t03ID(1), t03ID(2), t03ID(3), t03TransferID(5)
	target := `"screenOwnerId":"` + own + `"`
	shape := t03Shape("pencil", "#00ff00", "0.01", `[{"x":0.1,"y":0.1},{"x":0.9,"y":0.9}]`)
	stroke := `{"points":[{"x":0.1,"y":0.2}],"tool":"pen","color":"#ff0000","width":0.01}`
	ref := `{` + target + `,"annotationId":"a:1"}`
	pos := `{"lat":45.4,"lon":9.1,"accuracy":10,"altitude":120.5,"timestamp":1700000000000}`
	dc := func(t, rest string) string { return `{"t":"` + t + `"` + rest + `}` }
	sdp := `"sdp":"v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\n"`
	hello := `"protocol":{"major":1,"minor":0},"client":{"app":"aedes-web","version":"1.0.0","device":"desktop"}`
	return []t03FuzzRow{
		// session, room, lobby, peer, moderation, webrtc, chat, caption (P2-T02)
		t03Row[SessionHello]("session.hello", t03Default, `{`+hello+`,"capabilities":["e2ee-relay"],"locale":"it-IT"}`, `{`+hello+`}`),
		t03Row[SessionResume]("session.resume", t03Default, `{"resumeToken":"`+t02Token+`",`+hello+`,"lastRecvId":"`+rid+`"}`),
		t03Row[SessionPing]("session.ping", t03Default, `{}`),
		t03Row[SessionICERefresh]("session.ice_refresh", t03Default, `{}`),
		t03Row[SessionTokenRefresh]("session.token.refresh", t03Default, `{}`),
		t03Row[RoomJoin]("room.join", t03Default,
			`{"displayName":"Ada","clientUuid":"`+rid+`","media":{"hasAudio":true,"hasVideo":true,"audio":true,"video":false,"screen":false,"hand":false,"rec":false,"privacy":false},"client":{"os":"macOS","browser":"Chrome","device":"desktop"},"durationSec":600,"notify":true}`,
			`{"displayName":"Zoë","avatar":"https://example.com/a.png","clientUuid":"`+rid+`","password":"pw","breakoutTicket":"`+t02JWT+`","media":{},"client":{}}`),
		t03Row[RoomLeave]("room.leave", t03Default, `{"reason":"user"}`, `{}`),
		t03Row[RoomLock]("room.lock", t03Default, `{"password":"secret"}`),
		t03Row[RoomUnlock]("room.unlock", t03Default, `{}`),
		t03Row[RoomJoinLockSet]("room.joinlock.set", t03Default, `{"enabled":true}`),
		t03Row[RoomPasswordCheck]("room.password.check", t03Default, `{"password":"pw"}`),
		t03Row[LobbyAccept]("lobby.accept", t03Default, `{}`),
		t03Row[LobbyReject]("lobby.reject", t03Default, `{}`),
		t03Row[LobbyAcceptAll]("lobby.accept_all", t03Default, `{}`),
		t03Row[LobbyRejectAll]("lobby.reject_all", t03Default, `{}`),
		t03Row[LobbySet]("lobby.set", t03Default, `{"enabled":true}`),
		t03Row[PeerStatus]("peer.status", t03Default, `{"media":{"audio":false,"hand":true}}`),
		t03Row[PeerRename]("peer.rename", t03Default, `{"displayName":"Ada","avatar":""}`, `{"displayName":"Zoë"}`),
		t03Row[ModerationMute]("moderation.mute", t03Default, `{}`),
		t03Row[ModerationHide]("moderation.hide", t03Default, `{}`),
		t03Row[ModerationStopScreen]("moderation.stop_screen", t03Default, `{}`),
		t03Row[ModerationNoiseSuppression]("moderation.noise_suppression", t03Default, `{"enabled":true}`),
		t03Row[ModerationKick]("moderation.kick", t03Default, `{"reason":"spam"}`, `{}`),
		t03Row[ModerationBan]("moderation.ban", t03Default, `{"reason":"abuse"}`),
		t03Row[ModerationEjectAll]("moderation.eject_all", t03Default, `{"reason":"end"}`),
		t03Row[ModerationRecordingNotice]("moderation.recording_notice", t03Default, `{"active":true,"text":"This meeting is recorded"}`, `{"active":false}`),
		t03Row[ModerationRoleSet]("moderation.role.set", t03Default, `{"role":"presenter"}`),
		t03Row[WebRTCOffer]("webrtc.offer", t03Default, `{"gen":1,`+sdp+`,"transceivers":{"0":"mic","1":"cam"},"iceRestart":false,"fpAuth":"`+t02Token+`"}`),
		t03Row[WebRTCAnswer]("webrtc.answer", t03Default, `{"gen":1,`+sdp+`,"transceivers":{"0":"mic"}}`),
		t03Row[WebRTCIce]("webrtc.ice", t03Default, `{"gen":1,"candidate":"candidate:1 1 udp 2122260223 192.0.2.1 54400 typ host","sdpMid":"0","sdpMLineIndex":0,"usernameFragment":"abcd"}`, `{"gen":1,"candidate":""}`),
		t03Row[WebRTCRestart]("webrtc.restart", t03Default, `{"gen":2,"reason":"ice_failed"}`),
		t03Row[ChatRelay]("chat.relay", ChatRelayBodyMaxBytes+t03EnvelopeSlack,
			`{"body":{"msgId":"`+rid+`","text":"ciao","kind":"text","private":false},"recipients":["`+peer+`"]}`,
			`{"body":{"msgId":"`+rid+`","text":"gif","kind":"gif","private":false,"gifUrl":"https://media.example.com/a.gif"}}`,
			`{"body":`+t03Sealed+`}`),
		t03Row[ChatRoomEmoji]("chat.room_emoji", t03Default, `{"emoji":"🎉","shortcodes":":tada:"}`),
		t03Row[CaptionRequestStart]("caption.request_start", t03Default, `{"language":"it-IT","engine":"webspeech"}`),
		t03Row[CaptionStop]("caption.stop", t03Default, `{}`),
		t03Row[CaptionConsent]("caption.consent", t03Default, `{"accepted":true}`),
		t03Row[CaptionRelay]("caption.relay", CaptionRelayBodyMaxBytes+t03EnvelopeSlack,
			`{"body":{"text":"hello","final":true,"lang":"en-US","at":1700000000000}}`, `{"body":`+t03Sealed+`}`),
		// whiteboard
		t03Row[WbSnapshotGet]("wb.snapshot.get", t03Default, `{}`),
		t03RowPost("wb.object.upsert", t03Wb, (*WbObjectUpsert).Validate, t03WbPost,
			`{"objectId":"o:1","object":{"type":"rect","left":1,"wbId":"x"}}`,
			`{"objectId":"o:2","object":{"type":"group","objects":[{"type":"i-text","text":"e\u0301"},{"type":"image","src":"`+t03PNGURL+`"}],"clipPath":{"type":"rect"}}}`,
			`{"objectId":"o:5","object":{"type":"i-text","text":"x","path":{"type":"path","path":[["M",0,0]]},"shadow":{"blur":1},"filters":[{"type":"Grayscale"}]}}`,
			`{"objectId":"o:4","object":{"type":"rect","fill":{"type":"pattern","source":"https://example.com/p.png"},"href":"x","top":1e3,"authorId":"a","version":"5"}}`,
			`{"objectId":"o:3","object":`+t03Sealed+`}`),
		t03Row[WbObjectRemove]("wb.object.remove", t03Default, `{"objectId":"o:1"}`),
		t03Row[WbPointer]("wb.pointer", t03Default, `{"x":1,"y":2,"active":true}`),
		t03Row[WbAction]("wb.action", t03Default, `{"action":"bgcolor","color":"#112233"}`, `{"action":"participant_names","enabled":true}`, `{"action":"undo"}`),
		t03Row[WbSnapshot]("wb.snapshot", WbSnapshotPartMaxBytes+16<<10,
			`{"snapshotId":"s","version":1,"part":1,"parts":1,"meta":{"version":1,"objectCount":1,"locked":false,"participantNames":false,"open":true},"objects":[{"objectId":"o:1","object":{"type":"rect"},"version":1,"authorId":"`+peer+`","authorName":"Ada"}]}`),
		// annotations
		t03Row[AnnotatePermissions]("annotate.permissions", t03Default, `{`+target+`,"allowed":true}`),
		t03Row[AnnotateStroke]("annotate.stroke", t03Default, `{`+target+`,"stroke":`+stroke+`,"end":false}`, `{`+target+`,"stroke":`+t03Sealed+`,"end":true}`),
		t03Row[AnnotateLaser]("annotate.laser", t03Default, `{`+target+`,"point":{"x":0.5,"y":0.5},"end":false}`, `{`+target+`,"point":`+t03Sealed+`,"end":true}`),
		t03Row[AnnotateShapeCreate]("annotate.shape.create", t03Default, `{`+target+`,"annotationId":"s:1","shape":`+shape+`}`, `{`+target+`,"annotationId":"s:2","shape":`+t03Sealed+`}`),
		t03RowFn("annotate.shape.restore", t03Default, (*AnnotateShapeCreate).ValidateRestore, `{`+target+`,"annotationId":"s:1","shape":`+shape+`,"drawerId":"`+peer+`"}`),
		t03Row[AnnotateShapeMove]("annotate.shape.move", t03Default, `{`+target+`,"annotationId":"s:1","points":[{"x":0,"y":0},{"x":1,"y":1}]}`),
		t03Row[AnnotateRef]("annotate.shape.delete", t03Default, ref),
		t03Row[AnnotateClear]("annotate.shape.clear", t03Default, `{`+target+`}`),
		t03RowFn("annotate.text.draft", t03Default, (*AnnotateText).ValidateDraft, `{`+target+`,"annotationId":"t:1","text":`+t03TextWith("text", `""`)+`}`),
		t03Row[AnnotateText]("annotate.text.create", t03Default, `{`+target+`,"annotationId":"t:1","text":`+t03TextBody+`}`, `{`+target+`,"annotationId":"t:1","text":`+t03Sealed+`}`),
		t03RowFn("annotate.text.restore", t03Default, (*AnnotateText).ValidateRestore, `{`+target+`,"annotationId":"t:1","text":`+t03TextBody+`,"drawerId":"`+peer+`"}`),
		t03Row[AnnotateText]("annotate.text.update", t03Default, `{`+target+`,"annotationId":"t:1","text":`+t03TextBody+`}`),
		t03Row[AnnotateTextMove]("annotate.text.move", t03Default, `{`+target+`,"annotationId":"t:1","pos":{"x":0.2,"y":0.3}}`),
		t03Row[AnnotateRef]("annotate.text.delete", t03Default, ref),
		t03Row[AnnotateClear]("annotate.text.clear", t03Default, `{`+target+`}`),
		// file, player, geo
		t03Row[FileMetaMsg]("file.meta", t03Default, `{"transferId":"`+tid+`","meta":{"name":"a.txt","size":10,"mime":"text/plain"}}`, `{"transferId":"`+tid+`","meta":`+t03Sealed+`}`),
		t03Row[FileAbort]("file.abort", t03Default, `{"transferId":"`+tid+`"}`),
		t03Row[FileReceiveAbort]("file.receive_abort", t03Default, `{"transferId":"`+tid+`"}`),
		t03Row[PlayerOpen]("player.open", t03Default, `{"url":"https://example.com/a.mp4"}`),
		t03Row[PlayerClose]("player.close", t03Default, `{}`),
		t03Row[GeoRequest]("geo.request", t03Default, `{"requestId":"`+rid+`"}`),
		t03Row[GeoGrant]("geo.grant", t03Default, `{"requestId":"`+rid+`","position":`+pos+`}`, `{"requestId":"`+rid+`","position":`+t03Sealed+`}`),
		t03Row[GeoDeny]("geo.deny", t03Default, `{"requestId":"`+rid+`","reason":"denied"}`),
		// poll
		t03Row[PollCreate]("poll.create", t03Default, `{"question":"Q?","options":["a","B","b"],"anonymous":true}`),
		t03Row[PollVote]("poll.vote", t03Default, `{"pollId":"`+rid+`","option":1}`),
		t03Row[PollRef]("poll.close", t03Default, `{"pollId":"`+rid+`"}`),
		t03Row[PollRef]("poll.delete", t03Default, `{"pollId":"`+rid+`"}`),
		t03Row[PollListRequest]("poll.list", t03Default, `{}`),
		// breakout
		t03Row[BreakoutStateRequest]("breakout.state", t03Default, `{}`),
		t03Row[BreakoutOpen]("breakout.open", t03Default, `{"rooms":["A","B"],"durationMin":15,"allowReturn":true,"assignments":{"`+peer+`":1}}`),
		t03Row[BreakoutClose]("breakout.close", t03Default, `{}`),
		t03Row[BreakoutMoveReq]("breakout.move", t03Default, `{"roomIndex":-1}`),
		t03Row[BreakoutJoin]("breakout.join", t03Default, `{"roomIndex":0}`),
		t03Row[BreakoutReturn]("breakout.return", t03Default, `{}`),
		t03Row[BreakoutBroadcast]("breakout.broadcast", t03Default, `{"message":"hi","roomIndex":1}`),
		t03Row[BreakoutHelpReq]("breakout.help", t03Default, `{}`),
		// ai
		t03Row[AIRequest]("ai.request", t03Default, `{"prompt":"hi","excerpt":[{"peerId":"`+peer+`","text":"x","at":1}],"params":{"temperature":1,"maxTokens":10}}`),
		t03Row[AICancel]("ai.cancel", t03Default, `{"requestId":"`+rid+`"}`),
		t03Row[TranslateRequest]("translate.request", t03Default, `{"text":"ciao","targetLanguage":"en"}`),
		t03Row[TranscribeRequest]("transcribe.request", 1<<20+16<<10, `{"audio":"QUJD","mimeType":"audio/webm","language":"it","durationMs":100}`),
		// DataChannel
		t03Row[DCChatMsg]("dc.chat.msg", DCFrameMaxBytes, dc("chat.msg", `,"msgId":"`+rid+`","text":"hi","kind":"text","private":false,"sentAt":1`)),
		t03Row[DCChatReaction]("dc.chat.reaction", DCFrameMaxBytes, dc("chat.reaction", `,"msgId":"`+rid+`","emoji":"🎉","op":"add"`)),
		t03Row[DCChatEdit]("dc.chat.edit", DCFrameMaxBytes, dc("chat.edit", `,"msgId":"`+rid+`","text":"x"`)),
		t03Row[DCChatDelete]("dc.chat.delete", DCFrameMaxBytes, dc("chat.delete", `,"msgId":"`+rid+`"`)),
		t03Row[DCSpeech]("dc.speech", DCFrameMaxBytes, dc("speech", `,"text":"x","final":true,"at":1`)),
		t03Row[DCMicVolume]("dc.mic.volume", DCFrameMaxBytes, dc("mic.volume", `,"v":50`)),
		t03Row[DCEditorOpen]("dc.editor.open", DCFrameMaxBytes, dc("editor.open", ``)),
		t03Row[DCEditorLock]("dc.editor.lock", DCFrameMaxBytes, dc("editor.lock", `,"locked":true`)),
		t03Row[DCFileOffer]("dc.file.offer", DCFrameMaxBytes, dc("file.offer", `,"transferId":"`+tid+`","name":"a.txt","size":10,"mime":"","chunkBytes":65512,"sha256":true,"private":false`)),
		t03Row[DCFileAccept]("dc.file.accept", DCFrameMaxBytes, dc("file.accept", `,"transferId":"`+tid+`","resumeFrom":0`)),
		t03Row[DCFileReject]("dc.file.reject", DCFrameMaxBytes, dc("file.reject", `,"transferId":"`+tid+`","reason":"busy"`)),
		t03Row[DCFileProgress]("dc.file.progress", DCFrameMaxBytes, dc("file.progress", `,"transferId":"`+tid+`","receivedBytes":5`)),
		t03Row[DCFileDone]("dc.file.done", DCFrameMaxBytes, dc("file.done", `,"transferId":"`+tid+`","totalBytes":5,"chunks":1`)),
		t03Row[DCFileAck]("dc.file.ack", DCFrameMaxBytes, dc("file.ack", `,"transferId":"`+tid+`","ok":true,"sha256Match":false`)),
		t03Row[DCFileCancel]("dc.file.cancel", DCFrameMaxBytes, dc("file.cancel", `,"transferId":"`+tid+`","by":"sender","reason":"stalled"`)),
		t03Row[DCFrag]("dc.frag", DCFrameMaxBytes, dc("frag", `,"fid":"`+rid+`","i":0,"n":2,"d":"{"`)),
	}
}()

var t03FuzzIndex = func() map[string]t03FuzzRow {
	m := make(map[string]t03FuzzRow, len(t03FuzzRows))
	for _, r := range t03FuzzRows {
		m[r.typ] = r
	}
	return m
}()

// t03WbPost is the post-condition of a validated whiteboard upsert. It
// re-derives the guarantees independently of the validator's walk: the stored
// object has no reserved key at any depth, every src/source is a safe image
// source, no other string is a loadable URL, every number is in range, every
// Fabric object has a known type; and validating the output yields the same bytes.
func t03WbPost(p *WbObjectUpsert) error {
	if IsSealed(p.Object) {
		return nil
	}
	dec := json.NewDecoder(strings.NewReader(string(p.Object)))
	dec.UseNumber()
	var root map[string]any
	if err := dec.Decode(&root); err != nil {
		return errors.New("stored object is not a JSON object")
	}
	if err := t03WbCheckObject(root, true); err != nil {
		return err
	}
	again := WbObjectUpsert{ObjectID: p.ObjectID, Object: append(json.RawMessage(nil), p.Object...)}
	if err := again.Validate(NewValidator()); err != nil {
		return errors.New("stored object fails validation: " + err.Error())
	}
	if string(again.Object) != string(p.Object) {
		return errors.New("validation of the stored object is not idempotent")
	}
	return nil
}

func t03WbCheckObject(m map[string]any, fabric bool) error {
	for _, k := range WbReservedKeys {
		if _, ok := m[k]; ok {
			return errors.New("reserved key survived: " + k)
		}
	}
	if fabric {
		if ty, _ := m["type"].(string); !slices.Contains(WbObjectTypes, ty) {
			return errors.New("fabric object with an unknown type")
		}
	} else if ty, has := m["type"]; has {
		name, _ := ty.(string)
		known := slices.Contains(WbObjectTypes, name)
		for _, n := range WbNestedTypes {
			known = known || strings.EqualFold(n, name)
		}
		if !known {
			return errors.New("nested object with an unknown type survived")
		}
	}
	for k, v := range m {
		switch x := v.(type) {
		case string:
			switch {
			case k == "src" || k == "source":
				if !isSafeWbImageSrc(x) {
					return errors.New("unsafe image source survived")
				}
			case k == "text":
			case hasLoadableScheme(x):
				return errors.New("loadable URL survived under " + k)
			}
		default:
			if k == "src" || k == "source" {
				return errors.New("non-string source survived")
			}
			if mm, isMap := v.(map[string]any); isMap && k == "path" && mm["type"] != "path" {
				return errors.New("text path of the wrong type survived")
			}
			if err := t03WbCheckValue(v, k == "objects", k == "clipPath" || k == "path"); err != nil {
				return err
			}
		}
	}
	return nil
}

func t03WbCheckValue(v any, fabricChildren, clip bool) error {
	switch x := v.(type) {
	case json.Number:
		if f, err := x.Float64(); err != nil || math.IsInf(f, 0) || math.IsNaN(f) || math.Abs(f) > WbNumberMax {
			return errors.New("out-of-range number survived")
		}
	case string:
		if hasLoadableScheme(x) {
			return errors.New("loadable URL survived in an array")
		}
	case []any:
		for _, el := range x {
			if err := t03WbCheckValue(el, fabricChildren, false); err != nil {
				return err
			}
		}
	case map[string]any:
		return t03WbCheckObject(x, fabricChildren || clip)
	}
	return nil
}

// t03CheckValidationError fails the test unless err is a registry-coded error
// with a short field pointer that does not echo input.
func t03CheckValidationError(t testing.TB, typ string, err error) {
	t.Helper()
	var ce *CodedError
	if !errors.As(err, &ce) {
		t.Fatalf("%s: validator returned an uncoded error: %v", typ, err)
	}
	if !ce.Code.Valid() {
		t.Fatalf("%s: unregistered code %q", typ, ce.Code)
	}
	if (ce.Field != "" && !strings.HasPrefix(ce.Field, "/payload")) || len(ce.Field) > 256 {
		t.Fatalf("%s: bad field pointer %q", typ, ce.Field)
	}
	if len(ce.Message) > 200 {
		t.Fatalf("%s: long message %q", typ, ce.Message)
	}
}

func FuzzValidatePayload(f *testing.F) {
	var sel uint8 // row number; the table has fewer than 256 rows (checked by TestPayloadsFuzzTable)
	for _, r := range t03FuzzRows {
		for _, s := range r.seeds {
			f.Add(sel, []byte(s))
		}
		sel++
	}
	f.Fuzz(func(t *testing.T, sel uint8, raw []byte) {
		row := t03FuzzRows[int(sel)%len(t03FuzzRows)]
		if len(raw) > row.maxBytes {
			return
		}
		t03RunRow(t, row, raw)
	})
}

// t03RunRow runs one row on raw: a post-condition failure or an uncoded error fails the test.
func t03RunRow(t testing.TB, row t03FuzzRow, raw []byte) {
	t.Helper()
	err := row.run(raw)
	if err == nil {
		return
	}
	var pe *t03PostError
	if errors.As(err, &pe) {
		t.Fatalf("%s: %v", row.typ, pe)
	}
	t03CheckValidationError(t, row.typ, err)
}

// t03FuzzClientToServer lists the payload structs of P2-T02 that a client sends
// to the server (or relays to other members): each must have a row, so that
// FuzzValidatePayload covers every payload of the package that arrives from the
// network. The structs of P2-T03 are covered by their own rows above.
var t03FuzzClientToServer = []string{
	"SessionHello", "SessionResume", "SessionPing", "SessionICERefresh", "SessionTokenRefresh",
	"RoomJoin", "RoomLeave", "RoomLock", "RoomUnlock", "RoomJoinLockSet", "RoomPasswordCheck",
	"LobbyAccept", "LobbyReject", "LobbyAcceptAll", "LobbyRejectAll", "LobbySet",
	"PeerStatus", "PeerRename",
	"ModerationMute", "ModerationHide", "ModerationStopScreen", "ModerationNoiseSuppression",
	"ModerationKick", "ModerationBan", "ModerationEjectAll", "ModerationRecordingNotice", "ModerationRoleSet",
	"WebRTCOffer", "WebRTCAnswer", "WebRTCIce", "WebRTCRestart",
	"ChatRelay", "ChatRoomEmoji",
	"CaptionRequestStart", "CaptionStop", "CaptionConsent", "CaptionRelay",
}

// TestPayloadsFuzzTableCoversEveryClientPayload checks the table against the list above.
func TestPayloadsFuzzTableCoversEveryClientPayload(t *testing.T) {
	have := map[string]bool{}
	for _, r := range t03FuzzRows {
		have[r.goType] = true
	}
	for _, name := range t03FuzzClientToServer {
		if !have[name] {
			t.Errorf("no fuzz row decodes into %s", name)
		}
	}
}

// TestPayloadsFuzzTable runs the fuzz table without the fuzzer: every seed must
// validate, no prefix of a seed may panic, and the table must be coherent.
func TestPayloadsFuzzTable(t *testing.T) {
	if len(t03FuzzRows) > 255 {
		t.Fatal("the fuzz selector is a uint8: at most 255 rows")
	}
	if len(t03FuzzIndex) != len(t03FuzzRows) {
		t.Fatal("duplicate type name in the fuzz table")
	}
	for _, r := range t03FuzzRows {
		if len(r.seeds) == 0 || r.maxBytes <= 0 {
			t.Errorf("%s: row without seeds or limit", r.typ)
		}
		for i, s := range r.seeds {
			if err := r.decode([]byte(s)); err != nil {
				t.Errorf("%s seed %d does not decode: %v", r.typ, i, err)
				continue
			}
			if err := r.run([]byte(s)); err != nil {
				t.Errorf("%s seed %d: %v", r.typ, i, err)
			}
			for n := 0; n < len(s); n++ { // truncations: mostly undecodable, must never panic
				t03RunRow(t, r, []byte(s[:n]))
			}
		}
	}
}
