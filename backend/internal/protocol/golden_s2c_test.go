package protocol

import "strconv"

// Server to client payloads of the golden table: the smallest valid one of every type, and a
// maximal one where the type has a limit that the server fills. A relayed type reuses the
// maximum of its client to server Spec (the copy carries the same members) unless the
// server adds members, in which case goldenMaxS2C names it.

func goldenPeerInfo(n int) string {
	return `{"peerId":"` + gid(n) + `","displayName":"Ada","role":"guest","media":` + goldenMedia() + `,"joinedAt":1794825600000,"connection":"online","authenticated":false,"nameVerified":false}`
}

const (
	goldenICE = `{"servers":[{"urls":["stun:turn.example.com:3478"]}],"transportPolicy":"all","expiresAt":1794868800000}`
	goldenWb  = `{"version":0,"objectCount":0,"locked":false,"participantNames":false,"open":false}`
	goldenPol = `{"enabled":false,"broadcastAllowed":false,"broadcastProviders":[],"privateAllowed":false,"byokAllowed":false}`
)

func goldenPollView(options int) string {
	opts := gN(options, func(i int) string {
		return `{"text":"` + strconv.Itoa(i) + `","votes":0}`
	})
	return `{"id":"` + gid(7) + `","question":"Q?","anonymous":true,"open":true,"createdAt":1794825600000,"creatorName":"Ada","isMine":false,"myVote":-1,"totalVotes":0,"options":` + gList(opts...) + `}`
}

const goldenWelcome = `{"sessionId":"01937a10-a9fe-7000-8000-00000000abcd","peerId":"01937a10-aa01-7f00-9abc-000000000001","resumeToken":"q8w0bD6c1Yv0tq9mJp1o5x0b0H5u2tQ1d3Zx9mQwE2k","resumeGraceMs":30000,"resumed":false,"serverTime":1794825600050,"protocol":{"major":1,"minor":0},"server":{"version":"1.0.0"},"identity":{"authenticated":false,"kind":"anonymous","nameLocked":false,"presenterHint":false},"features":{"lobby":true,"breakout":true,"polls":true,"whiteboard":true,"annotate":true,"editor":true,"fileTransfer":{"enabled":true,"maxBytes":2147483648},"captions":{"webSpeech":true,"whisper":{"enabled":false,"segmentSeconds":3}},"translation":{"enabled":false,"maxChars":1000,"languages":[{"code":"en","name":"English"},{"code":"it","name":"Italiano"}]},"ai":{"enabled":true,"broadcast":true,"byok":false},"gifSearch":true,"geo":true,"player":true,"recording":true,"ban":true,"e2eeRelay":true,"survey":{"active":false},"redirect":{"active":false},"hostProtected":false,"userAuth":false},"limits":{"maxEnvelopeBytes":65536,"maxWbObjectBytes":524288,"chatMaxChars":4000,"displayNameMax":64,"maxParticipants":8,"pollMaxPerRoom":20,"pollMaxOptions":10,"breakoutMaxRooms":20,"ackTimeoutMs":10000},"ice":{"servers":[{"urls":["stun:turn.example.com:3478"]},{"urls":["turn:turn.example.com:3478?transport=udp","turns:turn.example.com:443?transport=tcp"],"username":"1794868800:01937a10-aa01-7f00-9abc-000000000001","credential":"3xQm0bF1q2Wl7Yk5mJm3m4bT0bE="}],"transportPolicy":"all","expiresAt":1794868800000},"heartbeat":{"pingIntervalMs":15000,"clientIdleProbeMs":20000,"clientProbeTimeoutMs":10000}}`

var goldenMinS2C = func() map[MessageType]string {
	own := gid(1)
	tg := `"screenOwnerId":"` + own + `"`
	ref := `{` + tg + `,"annotationId":"a:1"}`
	shape := t03Shape("pencil", "#00ff00", "0.01", `[{"x":0.1,"y":0.1},{"x":0.9,"y":0.9}]`)
	stroke := `{"points":[{"x":0.1,"y":0.2}],"tool":"pen","color":"#ff0000","width":0.01}`
	member := `{"peerId":"` + gid(4) + `","displayName":"Ada","presenter":false}`
	bstate := `{"active":true,"isManager":true,"now":1794825600000,"isMain":true,"endsAt":1794829200000,"allowReturn":true,"helpRequested":false,"mainMembers":[` + member + `],"rooms":[{"index":0,"name":"A","members":[` + member + `]}]}`
	return map[MessageType]string{
		"session.welcome":  goldenWelcome,
		"session.pong":     `{"serverTime":1794825600050}`,
		"session.error":    `{"code":"rate.limited","message":"wb.object.upsert rate exceeded","retryAfterMs":400,"refId":"` + gid(5) + `","refType":"wb.object.upsert","fatal":false}`,
		"session.shutdown": `{"reason":"restart","message":"","reconnectAfterMs":2000}`,
		"session.kicked":   `{"kind":"kick","banned":false}`,
		"ack":              `{"ok":true}`,
		"room.joined": `{"roomId":"` + goldenRoom + `","mainRoomId":"` + goldenRoom + `","resumed":false,"self":` + goldenPeerInfo(1) + `,"peers":[],"room":{"locked":false,"joinLocked":false,"lobbyEnabled":false,"maxParticipants":8,"createdAt":1794825600000},"ice":` + goldenICE +
			`,"polls":[],"wb":` + goldenWb + `,"annotations":{"disabled":[],"shapes":[],"texts":[]},"aiPolicy":` + goldenPol + `,"apiToken":{"apiToken":"` + t02JWT + `","expiresAt":1794868800000}}`,
		"room.denied":                  `{"reason":"locked"}`,
		"room.peer.joined":             `{"peer":` + goldenPeerInfo(3) + `}`,
		"room.peer.left":               `{"peerId":"` + gid(3) + `","reason":"left"}`,
		"room.peer.updated":            `{"peerId":"` + gid(3) + `","changes":{"displayName":"Zoe"}}`,
		"room.updated":                 `{"locked":true}`,
		"room.timelimit.started":       `{"durationMs":3600000,"endsAt":1794829200000,"remainingMs":3600000,"reached":false}`,
		"room.timelimit.ended":         `{"graceMs":15000,"disconnectAt":1794829215000}`,
		"lobby.waiting":                `{"position":1,"since":1794825600000}`,
		"lobby.admitted":               `{}`,
		"lobby.rejected":               `{"reason":"rejected"}`,
		"lobby.list":                   `{"entries":[{"peerId":"` + gid(3) + `","displayName":"Ada","waitingSince":1794825600000,"authenticated":false}]}`,
		"moderation.mute":              `{}`,
		"moderation.hide":              `{}`,
		"moderation.stop_screen":       `{}`,
		"moderation.noise_suppression": `{"enabled":true}`,
		"moderation.recording_notice":  `{"active":false}`,
		"webrtc.offer":                 `{"gen":1,"sdp":"v=0\r\n","transceivers":{"0":"mic"}}`,
		"webrtc.answer":                `{"gen":1,"sdp":"v=0\r\n"}`,
		"webrtc.ice":                   `{"gen":1,"candidate":""}`,
		"webrtc.restart":               `{"gen":2,"reason":"ice_failed"}`,
		"chat.relay":                   `{"body":{"msgId":"` + gid(3) + `","text":"ciao","kind":"text","private":false}}`,
		"chat.room_emoji":              `{"emoji":"🎉"}`,
		"caption.request_start":        `{"language":"it-IT","engine":"webspeech"}`,
		"caption.stop":                 `{}`,
		"caption.consent":              `{"accepted":true}`,
		"caption.relay":                `{"body":{"text":"hello","final":true,"lang":"en-US","at":1700000000000}}`,
		"wb.snapshot":                  `{"snapshotId":"s","version":1,"part":1,"parts":1,"meta":` + goldenWb + `,"objects":[]}`,
		"wb.object.upsert":             `{"objectId":"o:1","object":{"type":"rect"},"version":1,"authorId":"` + gid(3) + `","authorName":"Ada"}`,
		"wb.object.remove":             `{"objectId":"o:1","version":2}`,
		"wb.pointer":                   `{"x":1,"y":2,"active":true}`,
		"wb.action":                    `{"action":"bgcolor","color":"#112233","version":3}`,
		"annotate.permissions":         `{` + tg + `,"allowed":true}`,
		"annotate.stroke":              `{` + tg + `,"stroke":` + stroke + `,"end":false,"drawerId":"` + gid(3) + `"}`,
		"annotate.laser":               `{` + tg + `,"point":{"x":0.5,"y":0.5},"end":false,"drawerId":"` + gid(3) + `"}`,
		"annotate.shape.create":        `{` + tg + `,"annotationId":"s:1","shape":` + shape + `,"drawerId":"` + gid(3) + `"}`,
		"annotate.shape.restore":       `{` + tg + `,"annotationId":"s:1","shape":` + shape + `,"drawerId":"` + gid(3) + `"}`,
		"annotate.shape.move":          `{` + tg + `,"annotationId":"s:1","points":[{"x":0,"y":0},{"x":1,"y":1}]}`,
		"annotate.shape.delete":        ref,
		"annotate.shape.clear":         `{` + tg + `,"drawerId":"` + gid(3) + `"}`,
		"annotate.text.draft":          `{` + tg + `,"annotationId":"t:1","text":` + t03TextWith("text", `""`) + `,"drawerId":"` + gid(3) + `"}`,
		"annotate.text.create":         `{` + tg + `,"annotationId":"t:1","text":` + t03TextBody + `,"drawerId":"` + gid(3) + `"}`,
		"annotate.text.restore":        `{` + tg + `,"annotationId":"t:1","text":` + t03TextBody + `,"drawerId":"` + gid(3) + `"}`,
		"annotate.text.update":         `{` + tg + `,"annotationId":"t:1","text":` + t03TextBody + `,"drawerId":"` + gid(3) + `"}`,
		"annotate.text.move":           `{` + tg + `,"annotationId":"t:1","pos":{"x":0.2,"y":0.3}}`,
		"annotate.text.delete":         ref,
		"annotate.text.clear":          `{` + tg + `,"clearAll":true}`,
		"file.meta":                    `{"transferId":"` + t03TransferID(5) + `","meta":{"name":"a.txt","size":10,"mime":"text/plain"}}`,
		"file.abort":                   `{"transferId":"` + t03TransferID(5) + `"}`,
		"file.receive_abort":           `{"transferId":"` + t03TransferID(5) + `"}`,
		"player.open":                  `{"url":"https://example.com/a.mp4"}`,
		"player.close":                 `{}`,
		"geo.request":                  `{"requestId":"` + gid(3) + `"}`,
		"geo.grant":                    `{"requestId":"` + gid(3) + `","position":{"lat":45.4,"lon":9.1,"accuracy":10,"timestamp":1700000000000}}`,
		"geo.deny":                     `{"requestId":"` + gid(3) + `","reason":"denied"}`,
		"poll.list":                    `{"polls":[` + goldenPollView(2) + `]}`,
		"poll.update":                  `{"poll":` + goldenPollView(2) + `,"createdBy":"Ada"}`,
		"poll.deleted":                 `{"pollId":"` + gid(7) + `","deletedBy":"Ada"}`,
		"breakout.state":               `{"state":` + bstate + `,"reason":"opened"}`,
		"breakout.move":                `{"roomId":"` + registryBreakoutRoom + `","roomName":"A","isMain":false,"reason":"host","ticket":"` + t02JWT + `","expiresAt":1794829200000}`,
		"breakout.help":                `{"roomIndex":0,"roomName":"A","peerName":"Ada"}`,
		"breakout.ticket":              `{"roomId":"` + registryBreakoutRoom + `","ticket":"` + t02JWT + `","expiresAt":1794829200000}`,
		"breakout.message":             `{"message":"hi","fromName":"Ada","fromPeerId":"` + gid(3) + `"}`,
		"breakout.warning":             `{"endsAt":1794829200000,"remainingMs":60000}`,
		"ai.chunk":                     `{"requestId":"` + gid(6) + `","seq":0,"delta":"Hel","requestedBy":"` + gid(3) + `"}`,
		"ai.done":                      `{"requestId":"` + gid(6) + `","finishReason":"stop","text":"Hello","requestedBy":"` + gid(3) + `"}`,
		"ai.error":                     `{"requestId":"` + gid(6) + `","code":"ai.provider_error","message":"upstream failed","requestedBy":"` + gid(3) + `"}`,
		"ai.policy":                    goldenPol,
	}
}()

// goldenMaxS2C names the server to client payloads at their limits that cannot be derived
// from the client to server maximum of the same type.
var goldenMaxS2C = func() map[MessageType][]goldenBad {
	sealedObjs := gList(gN(8, func(i int) string {
		return `{"objectId":"o:` + strconv.Itoa(i) + `","object":` + registrySealedOfSize(WbSnapshotPartMaxBytes/8-1<<10) + `,"version":` + strconv.Itoa(i+1) + `,"authorId":"` + gid(3) + `","authorName":"` + gRep("a", WbAuthorNameMaxLen) + `"}`
	})...)
	return map[MessageType][]goldenBad{
		"wb.object.upsert": {{payload: `{"objectId":"` + gRep("o", 200) + `","object":` + registrySealedOfSize(WbObjectMaxBytes) + `,"version":9007199254740991,"authorId":"` + gid(3) + `","authorName":"` + gRep("a", WbAuthorNameMaxLen) + `"}`}},
		"wb.snapshot":      {{payload: `{"snapshotId":"s","version":9,"part":1,"parts":9,"meta":` + goldenWb + `,"objects":` + sealedObjs + `}`}},
		"ai.done":          {{payload: `{"requestId":"` + gid(6) + `","finishReason":"length","text":"` + gRep("t", OutboundEnvelopeMaxBytes-2048) + `","usage":{"promptTokens":1,"completionTokens":131072},"requestedBy":"` + gid(3) + `"}`}},
		"session.shutdown": {{payload: `{"reason":"maintenance","message":"` + gRep("m", ShutdownMessageMaxLen) + `","reconnectAfterMs":5000}`}},
		"poll.update":      {{payload: `{"poll":` + goldenPollView(PollOptionsMax) + `,"createdBy":"` + gRep("a", PollVoterNameMaxLen) + `","closedBy":"` + gRep("b", PollVoterNameMaxLen) + `"}`}},
		"poll.list":        {{payload: `{"polls":` + gList(gN(PollsPerRoomMax, func(int) string { return goldenPollView(PollOptionsMax) })...) + `}`}},
	}
}()
