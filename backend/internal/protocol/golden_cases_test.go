package protocol

import (
	"fmt"
	"strconv"
	"strings"
)

// The table of golden cases (P2-T05). golden_test.go checks the committed files under
// testdata/golden against the code; `AEDES_UPDATE_GOLDEN=1 go test -run TestGoldenRegenerate`
// rewrites the tree from this table. Names start with golden.

// goldenCase is one fixture: a full envelope plus, for a rejected one, the expected error.
type goldenCase struct {
	dir     Direction
	typ     MessageType
	name    string
	room    string // roomId of the envelope ("" = absent)
	target  string // targetPeerId of the envelope ("" = absent)
	payload string // JSON text of the payload; ignored when frame is set
	frame   string // the whole frame, for a case that is not built from members
	exact   int    // when > 0 the frame is padded with an unknown member to exactly this many bytes
	code    ErrorCode
	field   string // expected JSON pointer; "-" = whatever the decoder reports (recorded in the file)
}

func (c goldenCase) valid() bool { return c.code == "" }

// goldenBad is a hand-written rejected payload of a type.
type goldenBad struct {
	name    string
	payload string
	code    ErrorCode
	field   string
}

const (
	goldenRoom     = "progetto-alpha"
	goldenFrameID  = "0190a5c2-7e00-7000-8000-0000000000a1"
	goldenFrameTS  = 1794825600123
	goldenAckOf    = "0190a5c2-7e00-7000-8000-0000000000a0"
	goldenInvalid  = CodeProtocolInvalidPayload
	goldenTooLarge = CodeProtocolTooLarge
)

func gid(n int) string { return t03ID(n) }

// goldenFrame builds the frame of a case the way a sender would: the members in the order
// of the envelope, the id of a request and, for the server, senderId on the copy of a relay
// and ackOf on a response.
func goldenFrame(dir Direction, typ MessageType, room, target, payload string, ackOf, sender bool) string {
	var b strings.Builder
	b.WriteString(`{"id":"` + goldenFrameID + `","type":"` + string(typ) + `"`)
	if room != "" {
		b.WriteString(`,"roomId":"` + room + `"`)
	}
	if sender {
		b.WriteString(`,"senderId":"` + gid(2) + `"`)
	}
	if target != "" {
		b.WriteString(`,"targetPeerId":"` + target + `"`)
	}
	if payload != "" {
		b.WriteString(`,"payload":` + payload)
	}
	b.WriteString(`,"timestamp":` + strconv.Itoa(goldenFrameTS))
	if ackOf {
		b.WriteString(`,"ackOf":"` + goldenAckOf + `"`)
	}
	b.WriteString(`}`)
	return b.String()
}

// goldenEnvelopeOf returns (room, target, ackOf, sender) of the envelope that a message of
// the type carries in a direction.
func goldenEnvelopeOf(dir Direction, typ MessageType, max bool) (room, target string, ackOf, sender bool) {
	if !strings.HasPrefix(string(typ), "session.") {
		room = goldenRoom
		if max {
			room = registryBreakoutRoom
		}
	}
	c, hasC2S := Lookup(C2S, typ)
	if dir == C2S {
		if c.Target == TargetRequired {
			target = gid(9)
		}
		return room, target, false, false
	}
	s, _ := Lookup(S2C, typ)
	if s.Class == ClassResponse {
		ackOf = true
	}
	if hasC2S {
		sender = true
		if c.Target == TargetRequired {
			target = gid(9)
		}
	}
	return room, target, ackOf, sender
}

// ---- helpers for the payloads ----

func gRep(s string, n int) string { return strings.Repeat(s, n) }

// gStr is a JSON string of n repetitions of s.
func gStr(s string, n int) string { return `"` + gRep(s, n) + `"` }

// gList joins JSON values into an array.
func gList(items ...string) string { return "[" + strings.Join(items, ",") + "]" }

// gN builds n items with f(i).
func gN(n int, f func(i int) string) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = f(i)
	}
	return out
}

func gEscSDP(s string) string { return strings.NewReplacer("\r", `\r`, "\n", `\n`).Replace(s) }

// goldenDataURL is the longest valid PNG data URL of at most n bytes: the base64 part must be a
// multiple of four characters, so 48 KiB itself is not reachable (the limit is on the whole URL).
func goldenDataURL(n int) string {
	u := t03DataURL("png", []byte("\x89PNG\r\n\x1a\n"), 24)
	prefix := len(u) - 32
	return u + gRep("A", (n-prefix)/4*4-32)
}

// goldenDataURLOver is the shortest valid PNG data URL that is longer than n bytes.
func goldenDataURLOver(n int) string { return goldenDataURL(n + 4) }

// goldenJWT builds a JWT-shaped string of n bytes (three base64url segments).
func goldenJWT(n int) string {
	seg := (n - 2) / 3
	rest := n - 2 - 2*seg
	return gRep("a", seg) + "." + gRep("b", seg) + "." + gRep("c", rest)
}

func goldenMedia() string {
	return `{"hasAudio":true,"hasVideo":true,"audio":true,"video":true,"screen":true,"hand":true,"rec":true,"privacy":true}`
}

// goldenURL is an https media URL of exactly n bytes.
func goldenURL(n int) string {
	u := "https://example.com/"
	return u + gRep("a", n-len(u))
}

// goldenMaxC2S holds the payloads of every limit of a client to server type, at the limit.
// A type that is not listed has no variable limit: its longest seed of the fuzz table is its
// maximum. More than one entry makes more cases (valid-max, valid-max-<name>).
var goldenMaxC2S = map[MessageType][]goldenBad{}

// goldenBadC2S holds the rejected payloads, one per rule that the type has at its limit
// (limit + 1) or on its shape, with the pointer that the validator reports.
var goldenBadC2S = map[MessageType][]goldenBad{}

func init() {
	sdpBody := "v=0\r\n" + gRep("a", SDPMaxBytes-len("v=0\r\n"))
	sdpMax := gEscSDP(sdpBody)
	sdpOver := gEscSDP(sdpBody + "a")
	roles := []string{"mic", "cam", "screen", "screen-audio"}
	tmax := "{" + strings.Join(gN(TransceiversMax, func(i int) string { return `"` + strconv.Itoa(i) + `":"` + roles[i%4] + `"` }), ",") + "}"
	tover := "{" + strings.Join(gN(TransceiversMax+1, func(i int) string { return `"` + strconv.Itoa(i) + `":"` + roles[i%4] + `"` }), ",") + "}"
	caps := func(n int) string {
		return gList(gN(n, func(i int) string { return fmt.Sprintf(`"cap-%026d"`, i) })...)
	}
	hello := func(app string, major int, capsN int) string {
		return `{"protocol":{"major":` + strconv.Itoa(major) + `,"minor":` + strconv.Itoa(major) + `},"client":{"app":"` + app + `","version":` + gStr("v", ClientMetaFieldMaxLen) +
			`,"os":` + gStr("o", ClientMetaFieldMaxLen) + `,"osVersion":` + gStr("1", ClientMetaFieldMaxLen) + `,"browser":` + gStr("b", ClientMetaFieldMaxLen) +
			`,"browserVersion":` + gStr("2", ClientMetaFieldMaxLen) + `,"device":"mobile"},"capabilities":` + caps(capsN) + `,"locale":"zh-Hant-TW"}`
	}
	longPoints := registryPoints(AnnotateShapePointsMax)
	shapeOf := func(points string) string {
		return `{"tool":"pencil","color":"#00ff00","width":0.01,"points":` + points + `}`
	}
	target := `"screenOwnerId":"` + gid(1) + `"`
	bodyID := `"msgId":"` + gid(3) + `"`
	emojiText := gRep("\U0001F600", ChatTextMaxLen)
	recips := func(n int) string { return gList(gN(n, func(i int) string { return `"` + gid(100+i) + `"` })...) }
	chat := func(text, rec string) string {
		return `{"body":{` + bodyID + `,"text":"` + text + `","kind":"text","private":true},"recipients":` + rec + `}`
	}
	rooms := func(n int) string {
		return gList(gN(n, func(i int) string { return `"` + fmt.Sprintf("%040d", i) + `"` })...)
	}
	assign := "{" + strings.Join(gN(BreakoutAssignmentsMax, func(i int) string { return `"` + gid(200+i) + `":` + strconv.Itoa(i%20) }), ",") + "}"
	excerpt := func(lines, size, extra int) string {
		return gList(gN(lines, func(i int) string {
			n := size
			if i == lines-1 {
				n += extra
			}
			return `{"peerId":"` + gid(2) + `","text":"` + gRep("x", n) + `","at":1}`
		})...)
	}
	audio := func(n int) string {
		return `{"audio":"` + gRep("A", n) + `","mimeType":"audio/webm;codecs=opus","language":"zh-Hant-TW","durationMs":` + strconv.Itoa(TranscribeDurationMaxMs) + `}`
	}
	ice := func(cand int) string {
		return `{"gen":4294967295,"candidate":"` + gRep("c", cand) + `","sdpMid":"` + gRep("m", MidMaxLen) + `","sdpMLineIndex":65535,"usernameFragment":"` + gRep("u", ICEUsernameFragMaxLen) + `"}`
	}
	offer := func(sdp, tr string) string {
		return `{"gen":4294967295,"sdp":"` + sdp + `","transceivers":` + tr + `,"iceRestart":true,"fpAuth":"` + t02Token + `"}`
	}
	answer := func(sdp, tr string) string {
		return `{"gen":4294967295,"sdp":"` + sdp + `","transceivers":` + tr + `,"fpAuth":"` + t02Token + `"}`
	}
	join := func(name, avatar, pw, ticket string, dur int) string {
		return `{"displayName":"` + name + `","avatar":"` + avatar + `","clientUuid":"` + gid(3) + `","password":"` + pw + `","breakoutTicket":"` + ticket +
			`","media":` + goldenMedia() + `,"client":{"os":` + gStr("o", PeerClientOSMaxLen) + `,"browser":` + gStr("b", PeerClientBrowserMaxLen) + `,"device":"tablet"},"durationSec":` + strconv.Itoa(dur) + `,"notify":false}`
	}
	meta := func(name, mime string, size string) string {
		return `{"transferId":"` + t03TransferID(5) + `","meta":{"name":` + name + `,"size":` + size + `,"mime":` + mime + `}}`
	}
	pollOpt := gN(PollOptionsMax, func(i int) string { return `"` + fmt.Sprintf("%0*d", PollOptionMaxLen, i) + `"` })
	pollOpt11 := append(append([]string{}, pollOpt...), `"`+fmt.Sprintf("%0*d", PollOptionMaxLen, 99)+`"`)

	set := func(m map[MessageType][]goldenBad, t MessageType, b ...goldenBad) { m[t] = append(m[t], b...) }
	maxOf := func(t MessageType, p string) { set(goldenMaxC2S, t, goldenBad{name: "", payload: p}) }
	maxNamed := func(t MessageType, name, p string) { set(goldenMaxC2S, t, goldenBad{name: name, payload: p}) }
	bad := func(t MessageType, name, p string, code ErrorCode, field string) {
		set(goldenBadC2S, t, goldenBad{name: name, payload: p, code: code, field: field})
	}

	// session
	maxOf("session.hello", hello("a", ProtocolVersionMax, CapabilitiesMax))
	bad("session.hello", "capabilities-over-32", hello("a", 1, CapabilitiesMax+1), goldenInvalid, "/payload/capabilities")
	bad("session.hello", "app-over-32", hello(gRep("a", ClientMetaFieldMaxLen+1), 1, 0), goldenInvalid, "/payload/client/app")
	bad("session.hello", "major-over-1000", hello("a", ProtocolVersionMax+1, 0), goldenInvalid, "/payload/protocol/major")
	bad("session.resume", "token-wrong-length", `{"resumeToken":"`+t02Token+`A","protocol":{"major":1,"minor":0},"client":{"app":"a","version":"1"},"lastRecvId":"`+gid(3)+`"}`, goldenInvalid, "/payload/resumeToken")

	// room
	maxOf("room.join", join(gRep("a", DisplayNameMaxLen), goldenDataURL(AvatarDataURLMaxLen), gRep("p", PasswordMaxBytes), goldenJWT(BreakoutTicketMaxLen), RoomDurationMaxSec))
	bad("room.join", "display-name-over-64", join(gRep("a", DisplayNameMaxLen+1), "", "", "", 0), goldenInvalid, "/payload/displayName")
	bad("room.join", "avatar-over-48kib", join("Ada", goldenDataURLOver(AvatarDataURLMaxLen), "", "", 0), goldenInvalid, "/payload/avatar")
	bad("room.join", "password-over-128", join("Ada", "", gRep("p", PasswordMaxBytes+1), "", 0), goldenInvalid, "/payload/password")
	bad("room.join", "ticket-over-2048", join("Ada", "", "", goldenJWT(BreakoutTicketMaxLen+1), 0), goldenInvalid, "/payload/breakoutTicket")
	bad("room.join", "duration-over-limit", join("Ada", "", "", "", RoomDurationMaxSec+1), goldenInvalid, "/payload/durationSec")
	maxOf("room.lock", `{"password":"`+gRep("p", PasswordMaxBytes)+`"}`)
	bad("room.lock", "password-over-128", `{"password":"`+gRep("p", PasswordMaxBytes+1)+`"}`, goldenInvalid, "/payload/password")
	maxOf("room.password.check", `{"password":"`+gRep("p", PasswordMaxBytes)+`"}`)
	bad("room.password.check", "password-over-128", `{"password":"`+gRep("p", PasswordMaxBytes+1)+`"}`, goldenInvalid, "/payload/password")
	bad("room.joinlock.set", "enabled-not-bool", `{"enabled":"yes"}`, goldenInvalid, "-")

	// peer, moderation
	maxOf("peer.rename", `{"displayName":"`+gRep("a", DisplayNameMaxLen)+`","avatar":"`+goldenDataURL(AvatarDataURLMaxLen)+`"}`)
	bad("peer.rename", "display-name-over-64", `{"displayName":"`+gRep("a", DisplayNameMaxLen+1)+`"}`, goldenInvalid, "/payload/displayName")
	bad("peer.rename", "display-name-empty", `{"displayName":""}`, goldenInvalid, "/payload/displayName")
	for _, t := range []MessageType{"moderation.kick", "moderation.ban", "moderation.eject_all"} {
		maxOf(t, `{"reason":"`+gRep("r", ModerationReasonMaxLen)+`"}`)
		bad(t, "reason-over-200", `{"reason":"`+gRep("r", ModerationReasonMaxLen+1)+`"}`, goldenInvalid, "/payload/reason")
	}
	maxOf("moderation.recording_notice", `{"active":true,"text":"`+gRep("t", RecordingTextMaxLen)+`"}`)
	bad("moderation.recording_notice", "text-over-300", `{"active":true,"text":"`+gRep("t", RecordingTextMaxLen+1)+`"}`, goldenInvalid, "/payload/text")
	bad("moderation.role.set", "role-unknown", `{"role":"emperor"}`, goldenInvalid, "/payload/role")

	// webrtc
	maxOf("webrtc.offer", offer(sdpMax, tmax))
	bad("webrtc.offer", "sdp-over-limit", offer(sdpOver, `{"0":"mic"}`), goldenTooLarge, "/payload/sdp")
	bad("webrtc.offer", "transceivers-over-16", offer("v=0", tover), goldenInvalid, "/payload/transceivers")
	maxOf("webrtc.answer", answer(sdpMax, tmax))
	bad("webrtc.answer", "sdp-over-limit", answer(sdpOver, `{"0":"mic"}`), goldenTooLarge, "/payload/sdp")
	maxOf("webrtc.ice", ice(ICECandidateMaxLen))
	bad("webrtc.ice", "candidate-over-1024", ice(ICECandidateMaxLen+1), goldenInvalid, "/payload/candidate")
	bad("webrtc.restart", "reason-unknown", `{"gen":1,"reason":"because"}`, goldenInvalid, "/payload/reason")

	// chat, caption
	maxOf("chat.relay", chat(emojiText, recips(ChatRecipientsMax)))
	maxNamed("chat.relay", "sealed", `{"body":`+registrySealedOfSize(ChatRelayBodyMaxBytes)+`,"recipients":`+recips(1)+`}`)
	bad("chat.relay", "text-over-4000", chat(gRep("a", ChatTextMaxLen+1), "[]"), goldenInvalid, "/payload/body/text")
	bad("chat.relay", "recipients-over-64", chat("hi", recips(ChatRecipientsMax+1)), goldenInvalid, "/payload/recipients")
	bad("chat.relay", "sealed-over-limit", `{"body":`+registrySealedOfSize(ChatRelayBodyMaxBytes+1)+`}`, goldenTooLarge, "/payload/body")
	maxOf("chat.room_emoji", `{"emoji":"`+gRep("\U0001F389", ChatEmojiMaxLen)+`","shortcodes":"`+gRep("s", ChatShortcodesMaxLen)+`"}`)
	bad("chat.room_emoji", "emoji-over-16", `{"emoji":"`+gRep("\U0001F389", ChatEmojiMaxLen+1)+`"}`, goldenInvalid, "/payload/emoji")
	bad("caption.request_start", "language-not-bcp47", `{"language":"not a tag","engine":"webspeech"}`, goldenInvalid, "/payload/language")
	maxOf("caption.request_start", `{"language":"zh-Hant-TW","engine":"whisper"}`)
	maxOf("caption.relay", `{"body":{"text":"`+gRep("\U0001F600", SpeechTextMaxLen)+`","final":true,"lang":"zh-Hant-TW","at":9007199254740991}}`)
	maxNamed("caption.relay", "sealed", `{"body":`+registrySealedOfSize(CaptionRelayBodyMaxBytes)+`}`)
	bad("caption.relay", "text-over-1000", `{"body":{"text":"`+gRep("a", SpeechTextMaxLen+1)+`","final":true,"lang":"en","at":1}}`, goldenInvalid, "/payload/body/text")
	bad("caption.relay", "sealed-over-limit", `{"body":`+registrySealedOfSize(CaptionRelayBodyMaxBytes+1)+`}`, goldenTooLarge, "/payload/body")

	// whiteboard
	maxOf("wb.object.upsert", `{"objectId":"`+gRep("o", 200)+`","object":`+registrySealedOfSize(WbObjectMaxBytes)+`}`)
	bad("wb.object.upsert", "sealed-over-512kib", `{"objectId":"o:1","object":`+registrySealedOfSize(WbObjectMaxBytes+1)+`}`, CodeWBTooLarge, "/payload/object")
	bad("wb.object.upsert", "object-type-unknown", `{"objectId":"o:1","object":{"type":"video"}}`, goldenInvalid, "/payload/object/type")
	bad("wb.object.upsert", "object-not-an-object", `{"objectId":"o:1","object":"rect"}`, goldenInvalid, "/payload/object")
	bad("wb.object.remove", "object-id-grammar", `{"objectId":"bad id"}`, goldenInvalid, "/payload/objectId")
	bad("wb.action", "action-unknown", `{"action":"explode"}`, goldenInvalid, "/payload/action")

	// annotations
	for _, t := range []MessageType{"annotate.shape.create", "annotate.shape.restore"} {
		pre := `{` + target + `,"annotationId":"s:1",`
		if t == "annotate.shape.restore" {
			pre += `"drawerId":"` + gid(2) + `",`
		}
		maxOf(t, pre+`"shape":`+shapeOf(longPoints)+`}`)
		maxNamed(t, "sealed", pre+`"shape":`+registrySealedOfSize(AnnotateShapeMaxBytes)+`}`)
		bad(t, "sealed-over-160kib", pre+`"shape":`+registrySealedOfSize(AnnotateShapeMaxBytes+1)+`}`, goldenTooLarge, "/payload/shape")
		bad(t, "points-over-2048", pre+`"shape":`+shapeOf(registryPoints(AnnotateShapePointsMax+1))+`}`, goldenInvalid, "/payload/shape/points")
	}
	maxOf("annotate.shape.move", `{`+target+`,"annotationId":"s:1","points":`+longPoints+`}`)
	maxNamed("annotate.shape.move", "sealed", `{`+target+`,"annotationId":"s:1","points":`+registrySealedOfSize(AnnotateShapeMaxBytes)+`}`)
	bad("annotate.shape.move", "sealed-over-160kib", `{`+target+`,"annotationId":"s:1","points":`+registrySealedOfSize(AnnotateShapeMaxBytes+1)+`}`, goldenTooLarge, "/payload/points")
	bad("annotate.shape.move", "points-over-2048", `{`+target+`,"annotationId":"s:1","points":`+registryPoints(AnnotateShapePointsMax+1)+`}`, goldenInvalid, "/payload/points")
	for _, t := range []MessageType{"annotate.text.create", "annotate.text.update"} {
		maxOf(t, `{`+target+`,"annotationId":"t:1","text":`+t03TextWith("text", gStr("\U0001F600", AnnotateTextMaxLen))+`}`)
		bad(t, "text-over-1000", `{`+target+`,"annotationId":"t:1","text":`+t03TextWith("text", gStr("a", AnnotateTextMaxLen+1))+`}`, goldenInvalid, "/payload/text/text")
	}
	maxOf("annotate.text.restore", `{`+target+`,"annotationId":"t:1","drawerId":"`+gid(2)+`","text":`+t03TextWith("text", gStr("\U0001F600", AnnotateTextMaxLen))+`}`)
	bad("annotate.text.restore", "text-over-1000", `{`+target+`,"annotationId":"t:1","drawerId":"`+gid(2)+`","text":`+t03TextWith("text", gStr("a", AnnotateTextMaxLen+1))+`}`, goldenInvalid, "/payload/text/text")
	maxOf("annotate.text.draft", `{`+target+`,"annotationId":"t:1","text":`+t03TextWith("text", gStr("\U0001F600", AnnotateTextMaxLen))+`}`)
	maxOf("annotate.stroke", `{`+target+`,"stroke":{"points":`+registryPoints(AnnotateStrokePointsMax)+`,"tool":"pen","color":"#ff0000","width":0.05},"end":true}`)
	bad("annotate.stroke", "points-over-128", `{`+target+`,"stroke":{"points":`+registryPoints(AnnotateStrokePointsMax+1)+`,"tool":"pen","color":"#ff0000","width":0.05},"end":true}`, goldenInvalid, "/payload/stroke/points")
	bad("annotate.permissions", "allowed-not-bool", `{`+target+`,"allowed":"yes"}`, goldenInvalid, "-")

	// file, player, geo
	maxOf("file.meta", meta(gStr("a", FileNameMaxLen), gStr("m", FileMimeMaxLen), strconv.FormatInt(FileBytesMaxDefault, 10)))
	bad("file.meta", "name-over-255", meta(gStr("a", FileNameMaxLen+1), `"text/plain"`, "10"), CodeFileInvalidName, "/payload/meta/name")
	bad("file.meta", "size-over-limit", meta(`"a.txt"`, `"text/plain"`, strconv.FormatInt(FileBytesMaxDefault+1, 10)), CodeFileTooLarge, "/payload/meta/size")
	maxNamed("file.meta", "sealed", `{"transferId":"`+t03TransferID(5)+`","meta":`+registrySealedOfSize(1<<10)+`}`)
	maxOf("player.open", `{"url":"`+goldenURL(URLMaxLen)+`"}`)
	bad("player.open", "url-over-2048", `{"url":"`+goldenURL(URLMaxLen+1)+`"}`, CodePlayerInvalidURL, "/payload/url")
	bad("player.open", "url-not-https", `{"url":"javascript:alert(1)"}`, CodePlayerInvalidURL, "/payload/url")
	bad("geo.deny", "reason-unknown", `{"requestId":"`+gid(3)+`","reason":"shy"}`, goldenInvalid, "/payload/reason")

	// poll, breakout
	maxOf("poll.create", `{"question":"`+gRep("q", PollQuestionMaxLen)+`","options":`+gList(pollOpt...)+`,"anonymous":true}`)
	bad("poll.create", "question-over-300", `{"question":"`+gRep("q", PollQuestionMaxLen+1)+`","options":["a","b"],"anonymous":false}`, goldenInvalid, "/payload/question")
	bad("poll.create", "options-over-10", `{"question":"Q?","options":`+gList(pollOpt11...)+`,"anonymous":false}`, CodePollInvalidOptions, "/payload/options")
	bad("poll.create", "option-over-120", `{"question":"Q?","options":["a","`+gRep("o", PollOptionMaxLen+1)+`"],"anonymous":false}`, goldenInvalid, "/payload/options/1")
	bad("poll.vote", "poll-id-grammar", `{"pollId":"not-a-uuid","option":0}`, goldenInvalid, "/payload/pollId")
	maxOf("breakout.open", `{"rooms":`+rooms(BreakoutRoomsMax)+`,"durationMin":`+strconv.Itoa(BreakoutDurationMaxMinutes)+`,"allowReturn":false,"assignments":`+assign+`}`)
	bad("breakout.open", "rooms-over-20", `{"rooms":`+rooms(BreakoutRoomsMax+1)+`,"durationMin":15,"allowReturn":true}`, goldenInvalid, "/payload/rooms")
	bad("breakout.open", "name-over-40", `{"rooms":["`+gRep("n", BreakoutRoomNameMaxLen+1)+`"],"durationMin":15,"allowReturn":true}`, goldenInvalid, "/payload/rooms/0")
	bad("breakout.open", "duration-over-240", `{"rooms":["A"],"durationMin":`+strconv.Itoa(BreakoutDurationMaxMinutes+1)+`,"allowReturn":true}`, goldenInvalid, "/payload/durationMin")
	maxOf("breakout.broadcast", `{"message":"`+gRep("m", BreakoutMessageMaxLen)+`","roomIndex":19}`)
	bad("breakout.broadcast", "message-over-300", `{"message":"`+gRep("m", BreakoutMessageMaxLen+1)+`"}`, goldenInvalid, "/payload/message")

	// ai
	maxOf("ai.request", `{"prompt":"`+gRep("p", AIPromptMaxLen)+`","providerId":"`+gRep("a", AIProviderIDMaxLen)+`","model":"`+gRep("m", AIModelMaxLen)+`","excerpt":`+excerpt(8, AIExcerptLineMaxLen, 0)+`,"params":{"temperature":2,"maxTokens":8192}}`)
	bad("ai.request", "prompt-over-8000", `{"prompt":"`+gRep("p", AIPromptMaxLen+1)+`"}`, goldenInvalid, "/payload/prompt")
	bad("ai.request", "excerpt-line-over-2000", `{"prompt":"hi","excerpt":`+excerpt(1, AIExcerptLineMaxLen, 1)+`}`, goldenInvalid, "/payload/excerpt/0/text")
	bad("ai.request", "max-tokens-over-8192", `{"prompt":"hi","params":{"maxTokens":8193}}`, goldenInvalid, "/payload/params/maxTokens")
	maxOf("translate.request", `{"text":"`+gRep("t", TranslateCharsMaxDefault)+`","targetLanguage":"zh-Hant-TW","sourceLanguage":"zh-Hant-TW"}`)
	bad("translate.request", "text-over-1000", `{"text":"`+gRep("t", TranslateCharsMaxDefault+1)+`","targetLanguage":"en"}`, goldenInvalid, "/payload/text")
	maxOf("transcribe.request", audio(TranscribeAudioMaxChars))
	bad("transcribe.request", "audio-over-1mib", audio(TranscribeAudioMaxChars+1), goldenTooLarge, "/payload/audio")
	bad("transcribe.request", "duration-over-30s", `{"audio":"QUJD","mimeType":"audio/webm","language":"it","durationMs":`+strconv.Itoa(TranscribeDurationMaxMs+1)+`}`, goldenInvalid, "/payload/durationMs")
}
