package protocol

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Tests of the type registry (registry.go). Names start with TestRegistry.

// registryFrame builds a client frame of a type with the members that the router would see.
func registryFrame(typ, roomID, target, payload string) []byte {
	var b strings.Builder
	b.WriteString(`{"id":"` + t03ID(1) + `","type":"` + typ + `"`)
	if roomID != "" {
		b.WriteString(`,"roomId":"` + roomID + `"`)
	}
	if target != "" {
		b.WriteString(`,"targetPeerId":"` + target + `"`)
	}
	if payload != "" {
		b.WriteString(`,"payload":` + payload)
	}
	b.WriteString(`,"timestamp":1700000000000}`)
	return []byte(b.String())
}

// registryBreakoutRoom is the longest room id that a frame carries (83 bytes).
var registryBreakoutRoom = repeatStr("a", 64) + "~b20-0123456789ab"

// registryDecode runs a frame through DecodeEnvelopeFor with the client to server limits
// of the registry, and then through the one validation path of the type.
func registryDecode(t *testing.T, frame []byte) (Envelope, error) {
	t.Helper()
	env, err := DecodeEnvelopeFor(frame, TypeLimitsOf(C2S))
	if err != nil {
		return env, err
	}
	spec, ok := Lookup(C2S, env.Type)
	if !ok {
		t.Fatalf("%s: decoded but not registered", env.Type)
	}
	_, err = spec.DecodePayload(env.Payload, ValidateOptions{})
	return env, err
}

func TestRegistryHasEveryRowOfTheCatalogue(t *testing.T) {
	types := registeredTypes()
	if len(types) != 110 {
		t.Fatalf("%d type names registered, 02 section 5.1 has 110", len(types))
	}
	var c2sN, s2cN int
	for _, s := range registryOrder {
		if !IsMessageType(string(s.Type)) {
			t.Errorf("%s is not a well-formed message type", s.Type)
		}
		switch s.Dir {
		case C2S:
			c2sN++
		case S2C:
			s2cN++
		default:
			t.Errorf("%s has direction %d", s.Type, s.Dir)
		}
	}
	// 110 type names; 4 of them exist in both directions with their own payload (breakout.move,
	// breakout.state, breakout.help, poll.list) and the relays and "C to S, S to all" rows have a
	// delivered copy. The totals pin the table so that a dropped row is noticed.
	if c2sN != len(Specs(C2S)) || s2cN != len(Specs(S2C)) || c2sN+s2cN != len(registry) {
		t.Fatalf("direction counts disagree: %d + %d vs %d", c2sN, s2cN, len(registry))
	}
	if c2sN != 82 || s2cN != 74 {
		t.Errorf("registry has %d client and %d server specs, want 82 and 74", c2sN, s2cN)
	}
	for _, want := range []struct {
		typ MessageType
		dir Direction
	}{{"breakout.move", C2S}, {"breakout.move", S2C}, {"breakout.state", C2S}, {"breakout.state", S2C},
		{"breakout.help", C2S}, {"breakout.help", S2C}, {"poll.list", C2S}, {"poll.list", S2C},
		{"session.hello", C2S}, {"ack", S2C}} {
		if _, ok := Lookup(want.dir, want.typ); !ok {
			t.Errorf("no %s spec for %s", want.dir, want.typ)
		}
	}
	for _, none := range []struct {
		typ MessageType
		dir Direction
	}{{"session.hello", S2C}, {"ack", C2S}, {"session.welcome", C2S}, {"lobby.accept", S2C}, {"ai.chunk", C2S}, {"nope", C2S}} {
		if _, ok := Lookup(none.dir, none.typ); ok {
			t.Errorf("%s is registered for %s", none.typ, none.dir)
		}
	}
}

func TestRegistryDuplicateRegistrationPanics(t *testing.T) {
	defer func(order []Spec) { registryOrder = order }(slices.Clone(registryOrder))
	dup := func() { register(c2s("poll.vote", ClassRequest, AuthMember, rPoll, newOf[PollVote])) }
	for name, fn := range map[string]func(){
		"duplicate":        dup,
		"no payload":       func() { register(Spec{Type: "x.y", Dir: C2S, Class: ClassEvent}) },
		"no validation":    func() { register(c2s("x.y", ClassEvent, AuthMember, perSec(1, 1), newOf[struct{}])) },
		"retry on event":   func() { register(c2s("x.y", ClassEvent, AuthMember, perSec(1, 1), newOf[PollVote]).retry()) },
		"droppable relay":  func() { register(c2s("x.y", ClassEvent, AuthMember, perSec(1, 1), newOf[PollVote]).drop().relayed()) },
		"direction of s2c": func() { register(s2c("poll.update", ClassPush, newOf[PollUpdate])) },
	} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s: register did not panic", name)
				}
			}()
			fn()
		}()
	}
	if _, ok := Lookup(C2S, "x.y"); ok {
		t.Error("a rejected registration left a spec behind")
	}
}

// registryIndependentPair lists the types that exist in both directions with unrelated messages (a
// request and a push of another shape), not as a message and its delivered copy.
var registryIndependentPair = map[MessageType]bool{"breakout.move": true, "breakout.state": true, "breakout.help": true, "poll.list": true}

func TestRegistrySpecInvariants(t *testing.T) {
	buckets := map[string]rateRule{}
	for _, s := range registryOrder {
		name := string(s.Dir.String()) + " " + string(s.Type)
		if s.Retry && s.Class != ClassRequest {
			t.Errorf("%s: retry on a message that is not a request", name)
		}
		if s.Droppable && s.Relay {
			t.Errorf("%s: droppable and relay", name)
		}
		if s.EnvelopeMaxBytes() > EnvelopeMaxBytes {
			t.Errorf("%s: limit %d above the connection read limit %d", name, s.EnvelopeMaxBytes(), EnvelopeMaxBytes)
		}
		if s.Shape.MaxDepth < 0 || s.Shape.MaxDepth > JSONDepthMax || s.Shape.MaxTokens < 0 {
			t.Errorf("%s: shape %+v", name, s.Shape)
		}
		if s.Timeout < 0 || s.AckTimeout() <= 0 {
			t.Errorf("%s: timeout %v", name, s.Timeout)
		}
		if s.Rate < 0 || (s.Rate > 0 && s.Burst < 1) || (s.Rate == 0 && s.Burst > 1) {
			t.Errorf("%s: rate %v burst %d", name, s.Rate, s.Burst)
		}
		if len(s.Responses) > 0 && s.Class != ClassRequest {
			t.Errorf("%s: responses on a message that is not a request", name)
		}
		if s.Result != nil && s.Class != ClassRequest {
			t.Errorf("%s: result on a message that is not a request", name)
		}
		if s.Bucket != "" {
			r := rateRule{s.Bucket, s.Rate, s.Burst}
			if prev, ok := buckets[s.Bucket]; ok && prev != r {
				t.Errorf("%s: bucket %s has rate %v/%d here and %v/%d elsewhere", name, s.Bucket, s.Rate, s.Burst, prev.rate, prev.burst)
			}
			buckets[s.Bucket] = r
		}
		switch s.Dir {
		case C2S:
			if s.Class != ClassRequest && s.Class != ClassEvent {
				t.Errorf("%s: class %s", name, s.Class)
			}
			if s.New == nil || s.validate == nil {
				t.Errorf("%s: no payload or no validation", name)
			}
			if s.Auth < AuthPre || s.Auth > AuthHost {
				t.Errorf("%s: auth %s", name, s.Auth)
			}
			if s.Rate == 0 && s.Burst == 0 {
				t.Errorf("%s: no rate limit", name)
			}
			if s.Class == ClassEvent && (s.Retry || s.Result != nil || len(s.Responses) > 0 || s.Timeout != 0) {
				t.Errorf("%s: an event cannot have a retry, a result, responses or a timeout", name)
			}
			if s.Droppable && s.Class != ClassEvent {
				t.Errorf("%s: only events are droppable", name)
			}
			if s.Droppable != (s.Burst > 0 && slices.Contains([]string{"wb.pointer", "annotate.stroke", "annotate.laser", "annotate.text.draft"}, string(s.Type))) {
				t.Errorf("%s: droppable flag %v", name, s.Droppable)
			}
		case S2C:
			if s.Class != ClassPush && s.Class != ClassResponse {
				t.Errorf("%s: class %s", name, s.Class)
			}
			if s.Auth != AuthNone || s.Target != TargetNone || s.Retry || s.Bucket != "" || s.Rate != 0 || s.Burst != 0 ||
				s.Timeout != 0 || s.Result != nil || len(s.Responses) != 0 || s.validate != nil {
				// MaxBytes and Shape are the receive budget of the copy (TestRegistryS2C*), not a client policy.
				t.Errorf("%s: a server to client spec carries a client to server policy: %+v", name, s)
			}
			if s.New == nil {
				t.Errorf("%s: no payload", name)
			}
			// The delivered copy of a client message has the flags of the message.
			if c, ok := Lookup(C2S, s.Type); ok && !registryIndependentPair[s.Type] && (c.Relay != s.Relay || c.Droppable != s.Droppable || !slices.Equal(c.E2EE, s.E2EE)) {
				t.Errorf("%s: flags differ from the client to server spec", name)
			}
		}
		// Every spec with a payload builds a pointer to a struct that survives a JSON round trip.
		if s.New != nil {
			p := s.New()
			if rt := reflect.TypeOf(p); rt.Kind() != reflect.Pointer || rt.Elem().Kind() != reflect.Struct {
				t.Errorf("%s: New returns %T", name, p)
			} else if _, err := json.Marshal(p); err != nil {
				t.Errorf("%s: %v", name, err)
			}
		}
		if s.Result != nil {
			if rt := reflect.TypeOf(s.Result()); rt.Kind() != reflect.Pointer || rt.Elem().Kind() != reflect.Struct {
				t.Errorf("%s: Result returns %T", name, s.Result())
			}
		}
		for _, r := range s.Responses {
			if rs, ok := Lookup(S2C, r); !ok || rs.Class != ClassResponse {
				t.Errorf("%s: response %s is not a typed response", name, r)
			}
		}
	}
	// A typed response is named by at least one request, and is a response (not a push) only then.
	named := map[MessageType]bool{"ack": true}
	for _, s := range registryOrder {
		for _, r := range s.Responses {
			named[r] = true
		}
	}
	for _, s := range Specs(S2C) {
		if s.Class == ClassResponse && !named[s.Type] {
			t.Errorf("%s is a response that no request names", s.Type)
		}
	}
	if !t.Failed() && len(registryOrder) > 0 && Specs(C2S)[0].Type != "session.hello" {
		t.Errorf("registry order is not the order of 02 section 5.1: starts with %s", Specs(C2S)[0].Type)
	}
}

// TestRegistryPolicyOfEveryClientType pins the per-type policy of 02 section 5.1, 3.3 and 1.5 by
// type, independently of the table parsing of the drift test (which needs the specification).
func TestRegistryPolicyOfEveryClientType(t *testing.T) {
	type want struct {
		class    Class
		auth     AuthLevel
		target   TargetRule
		bucket   string
		rate     float64
		burst    int
		retry    bool
		timeout  time.Duration
		maxBytes int
	}
	req, evt := ClassRequest, ClassEvent
	cases := map[MessageType]want{
		"session.hello":                {req, AuthPre, TargetNone, "", 0, 1, false, 0, 0},
		"session.resume":               {req, AuthPre, TargetNone, "", 0, 1, false, 0, 0},
		"session.ping":                 {req, AuthSession, TargetNone, "", 1, 3, false, 0, 0},
		"session.ice_refresh":          {req, AuthSession, TargetNone, "", 1.0 / 60, 2, false, 0, 0},
		"session.token.refresh":        {req, AuthMember, TargetNone, "", 1.0 / 60, 3, false, 0, 0},
		"room.join":                    {req, AuthSession, TargetNone, "", 1, 3, false, 20 * time.Second, 0},
		"room.leave":                   {req, AuthLobbyOrMember, TargetNone, "", 1, 2, true, 0, 0},
		"room.lock":                    {req, AuthPresenter, TargetNone, "room_ctl", 2, 5, true, 0, 0},
		"room.password.check":          {req, AuthSession, TargetNone, "", 1, 3, false, 0, 0},
		"lobby.accept":                 {req, AuthPresenter, TargetRequired, "lobby", 10, 20, true, 0, 0},
		"lobby.accept_all":             {req, AuthPresenter, TargetNone, "", 1, 3, true, 0, 0},
		"peer.status":                  {evt, AuthMember, TargetNone, "", 10, 20, false, 0, 0},
		"peer.rename":                  {req, AuthMember, TargetNone, "", 0.2, 3, true, 0, 0},
		"moderation.mute":              {req, AuthPresenter, TargetOptional, "mod", 2, 10, true, 0, 0},
		"moderation.kick":              {req, AuthPresenter, TargetRequired, "mod", 2, 10, true, 0, 0},
		"moderation.eject_all":         {req, AuthPresenter, TargetNone, "", 0.1, 1, true, 0, 0},
		"moderation.role.set":          {req, AuthHost, TargetRequired, "", 1, 3, true, 0, 0},
		"webrtc.offer":                 {evt, AuthMember, TargetRequired, "sdp", 5, 20, false, 0, 0},
		"webrtc.ice":                   {evt, AuthMember, TargetRequired, "", 100, 300, false, 0, 2048},
		"webrtc.restart":               {evt, AuthMember, TargetRequired, "", 0.2, 3, false, 0, 0},
		"chat.relay":                   {req, AuthMember, TargetOptional, "", 5, 20, false, 0, 0},
		"chat.room_emoji":              {evt, AuthMember, TargetNone, "", 3, 6, false, 0, 0},
		"caption.consent":              {evt, AuthMember, TargetRequired, "", 2, 5, false, 0, 0},
		"caption.relay":                {evt, AuthMember, TargetNone, "", 5, 10, false, 0, 0},
		"wb.snapshot.get":              {req, AuthMember, TargetNone, "", 0.2, 2, false, 15 * time.Second, 0},
		"wb.object.upsert":             {req, AuthMember, TargetNone, "wb", 30, 120, true, 0, 640 << 10},
		"wb.pointer":                   {evt, AuthMember, TargetNone, "", 40, 40, false, 0, 0},
		"wb.action":                    {req, AuthPresenter, TargetNone, "", 2, 10, true, 0, 0},
		"annotate.permissions":         {req, AuthMember, TargetNone, "", 1, 3, true, 0, 0},
		"annotate.stroke":              {evt, AuthMember, TargetNone, "", 60, 120, false, 0, 0},
		"annotate.laser":               {evt, AuthMember, TargetNone, "", 60, 60, false, 0, 0},
		"annotate.shape.create":        {req, AuthMember, TargetNone, "ann", 20, 60, true, 0, AnnotateShapeEnvelopeMaxBytes},
		"annotate.shape.restore":       {req, AuthMember, TargetNone, "ann", 20, 60, true, 0, AnnotateShapeEnvelopeMaxBytes},
		"annotate.shape.move":          {req, AuthMember, TargetNone, "ann", 20, 60, true, 0, AnnotateShapeEnvelopeMaxBytes},
		"annotate.text.draft":          {evt, AuthMember, TargetNone, "", 20, 40, false, 0, 0},
		"annotate.text.create":         {req, AuthMember, TargetNone, "ann", 20, 60, true, 0, 0},
		"file.meta":                    {req, AuthMember, TargetOptional, "file", 5, 20, false, 0, 0},
		"file.receive_abort":           {evt, AuthMember, TargetRequired, "file", 5, 20, false, 0, 0},
		"player.open":                  {req, AuthMember, TargetOptional, "", 1, 3, false, 0, 0},
		"geo.request":                  {req, AuthPresenter, TargetRequired, "", 0.1, 2, false, 0, 0},
		"geo.grant":                    {req, AuthMember, TargetRequired, "", 1, 3, false, 0, 0},
		"poll.create":                  {req, AuthMember, TargetNone, "poll", 10, 3, true, 0, 0},
		"poll.list":                    {req, AuthMember, TargetNone, "", 1, 3, false, 0, 0},
		"breakout.state":               {req, AuthMember, TargetNone, "bo", 10, 3, false, 0, 0},
		"breakout.open":                {req, AuthPresenter, TargetNone, "bo", 10, 3, true, 0, 0},
		"breakout.move":                {req, AuthPresenter, TargetRequired, "bo", 10, 3, true, 0, 0},
		"breakout.broadcast":           {req, AuthPresenter, TargetNone, "", 1, 3, true, 0, 0},
		"ai.request":                   {req, AuthMember, TargetNone, "", 6.0 / 60, 3, false, 10 * time.Second, 0},
		"ai.cancel":                    {req, AuthMember, TargetNone, "", 2, 4, false, 0, 0},
		"translate.request":            {req, AuthMember, TargetNone, "", 20.0 / 60, 5, false, 30 * time.Second, 0},
		"transcribe.request":           {req, AuthMember, TargetNone, "", 40.0 / 60, 5, false, 35 * time.Second, 1<<20 + 1<<10},
		"moderation.recording_notice":  {req, AuthPresenter, TargetNone, "mod", 2, 10, true, 0, 0},
		"moderation.noise_suppression": {req, AuthPresenter, TargetOptional, "mod", 2, 10, true, 0, 0},
	}
	for typ, w := range cases {
		s, ok := Lookup(C2S, typ)
		if !ok {
			t.Errorf("%s not registered", typ)
			continue
		}
		got := want{s.Class, s.Auth, s.Target, s.Bucket, s.Rate, s.Burst, s.Retry, s.Timeout, s.MaxBytes}
		if got != w {
			t.Errorf("%s: got %+v, want %+v", typ, got, w)
		}
	}
	// Only the types of 02 section 1.5 have another envelope limit.
	var big []string
	for _, s := range Specs(C2S) {
		if s.MaxBytes != 0 {
			big = append(big, string(s.Type))
		}
	}
	wantBig := []string{"webrtc.ice", "wb.object.upsert", "annotate.shape.create", "annotate.shape.restore", "annotate.shape.move", "transcribe.request"}
	if !slices.Equal(big, wantBig) {
		t.Errorf("types with their own envelope limit: %v, want %v", big, wantBig)
	}
	// The typed responses of 02 section 3.2.
	for typ, want := range map[MessageType][]MessageType{
		"session.hello": {"session.welcome"}, "session.resume": {"session.welcome"}, "session.ping": {"session.pong"},
		"room.join": {"room.joined", "lobby.waiting", "room.denied"},
	} {
		if s, _ := Lookup(C2S, typ); !slices.Equal(s.Responses, want) {
			t.Errorf("%s: responses %v, want %v", typ, s.Responses, want)
		}
	}
	// "The result shape is given per type in section 5": every request that has one.
	results := map[MessageType]string{
		"session.ice_refresh": "ICEConfig", "session.token.refresh": "APITokenGrant", "room.password.check": "RoomPasswordCheckResult",
		"lobby.accept": "LobbyChangedResult", "lobby.reject": "LobbyChangedResult", "lobby.accept_all": "LobbyCountResult", "lobby.reject_all": "LobbyCountResult",
		"moderation.mute": "ModerationResult", "moderation.hide": "ModerationResult", "moderation.stop_screen": "ModerationResult",
		"moderation.noise_suppression": "ModerationResult", "moderation.kick": "ModerationResult", "moderation.ban": "ModerationResult",
		"moderation.eject_all": "ModerationResult", "chat.relay": "ChatRelayResult", "wb.snapshot.get": "WbSnapshotGetResult",
		"wb.object.upsert": "WbVersionResult", "wb.object.remove": "WbVersionResult", "wb.action": "WbVersionResult",
		"file.meta": "FileMetaResult", "poll.create": "PollCreateResult", "poll.list": "PollList", "breakout.state": "BreakoutState",
		"breakout.open": "BreakoutOpenResult", "breakout.move": "BreakoutMoveResult", "breakout.broadcast": "BreakoutBroadcastResult",
		"breakout.help": "BreakoutHelpResult", "ai.request": "AIRequestResult", "translate.request": "TranslateResult",
		"transcribe.request": "TranscribeResult",
	}
	for _, s := range Specs(C2S) {
		name := ""
		if s.Result != nil {
			name = reflect.TypeOf(s.Result()).Elem().Name()
		}
		if name != results[s.Type] {
			t.Errorf("%s: result %q, want %q", s.Type, name, results[s.Type])
		}
	}
}

func TestRegistryRelayFlagsFollowTheResumeRules(t *testing.T) {
	// 02 section 4.6: the relays replayed after a resume.
	want := []string{
		"webrtc.offer", "webrtc.answer", "webrtc.ice", "webrtc.restart", "chat.relay",
		"caption.request_start", "caption.stop", "caption.consent", "caption.relay",
		"file.meta", "file.abort", "file.receive_abort", "player.open", "player.close",
		"geo.request", "geo.grant", "geo.deny",
		"moderation.mute", "moderation.hide", "moderation.stop_screen", "moderation.noise_suppression",
		"breakout.move", "breakout.ticket", "breakout.message", "ai.chunk", "ai.done", "ai.error",
	}
	var got []string
	for _, s := range Specs(S2C) {
		if s.Relay {
			got = append(got, string(s.Type))
		}
	}
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Errorf("relay types %v, want %v", got, want)
	}
}

func TestRegistryTypeLimitsFunc(t *testing.T) {
	limits := TypeLimitsOf(C2S)
	if _, _, ok := limits("ack"); ok {
		t.Error("a server-only type is known to the client direction")
	}
	if _, _, ok := limits("no.such.type"); ok {
		t.Error("an unregistered type is known")
	}
	maxBytes, lim, ok := limits("poll.vote")
	if !ok || maxBytes != DefaultMessageMaxBytes || lim != DefaultDecodeLimits {
		t.Errorf("default limits: %d %+v %v", maxBytes, lim, ok)
	}
	maxBytes, lim, _ = limits("wb.object.upsert")
	if maxBytes != 640<<10 || lim.MaxTokens < WbObjectTokensMax+EnvelopeTokensMargin || lim.MaxDepth < WbObjectDepthMax+2 || lim.MaxDepth > JSONDepthMax {
		t.Errorf("wb.object.upsert limits: %d %+v", maxBytes, lim)
	}
	for _, typ := range []MessageType{"annotate.shape.create", "annotate.shape.restore", "annotate.shape.move"} {
		maxBytes, lim, _ = limits(typ)
		if maxBytes != AnnotateShapeEnvelopeMaxBytes || lim.MaxTokens != AnnotateShapeTokensMax || lim.MaxDepth != JSONDepthMax {
			t.Errorf("%s limits: %d %+v", typ, maxBytes, lim)
		}
	}
	maxBytes, lim, _ = limits("transcribe.request")
	if maxBytes != TranscribeAudioMaxChars+TranscribeEnvelopeOverhead || maxBytes > EnvelopeMaxBytes || lim != DefaultDecodeLimits {
		t.Errorf("transcribe.request limits: %d %+v", maxBytes, lim)
	}
	// The server to client direction is a separate registry: it knows the delivered copies.
	if _, _, ok := TypeLimitsOf(S2C)("ack"); !ok {
		t.Error("ack is unknown to the server to client direction")
	}
	if _, _, ok := TypeLimitsOf(S2C)("session.hello"); ok {
		t.Error("a client-only type is known to the server to client direction")
	}
}

// registrySeeds returns the valid payloads of a client type from the fuzz table.
func registrySeeds(typ MessageType) []string {
	if row, ok := t03FuzzIndex[string(typ)]; ok {
		return row.seeds
	}
	return nil
}

// TestRegistryEveryClientTypePassesTheRouterPath sends every valid seed of the fuzz table as a frame
// through DecodeEnvelopeFor with the registry limits and then through the validation of the type:
// the limits of the registry never reject a valid message, and the validation the registry reaches
// is the one the fuzz table exercises (restore, draft, configured limits included).
func TestRegistryEveryClientTypePassesTheRouterPath(t *testing.T) {
	for _, s := range Specs(C2S) {
		seeds := registrySeeds(s.Type)
		if len(seeds) == 0 {
			t.Errorf("%s: the fuzz table has no seed", s.Type)
			continue
		}
		target := ""
		if s.Target == TargetRequired {
			target = t03ID(9)
		}
		for i, seed := range seeds {
			env, err := registryDecode(t, registryFrame(string(s.Type), "main-room", target, seed))
			if err != nil {
				t.Errorf("%s seed %d: %v", s.Type, i, err)
				continue
			}
			if env.Type != s.Type {
				t.Errorf("%s seed %d: decoded as %s", s.Type, i, env.Type)
			}
		}
	}
}

func TestRegistryDecodePayload(t *testing.T) {
	poll, _ := Lookup(C2S, "poll.vote")
	if _, err := poll.DecodePayload(nil, ValidateOptions{}); CodeOf(err) != CodeProtocolInvalidPayload {
		t.Errorf("an absent payload of poll.vote: %v", err)
	}
	if _, err := poll.DecodePayload(json.RawMessage(`{"pollId":1}`), ValidateOptions{}); CodeOf(err) != CodeProtocolInvalidPayload || BodyOf(err).Field != "/payload" {
		t.Errorf("a payload of the wrong shape: %v", err)
	}
	if _, err := poll.DecodePayload(json.RawMessage(`{"pollId":"`+t03ID(1)+`","option":99}`), ValidateOptions{}); err != nil {
		// 99 is rejected by Validate? option is -1..9; the hub bounds it by the poll.
		if BodyOf(err).Field != "/payload/option" {
			t.Errorf("unexpected error %v", err)
		}
	}
	ping, _ := Lookup(C2S, "session.ping")
	if p, err := ping.DecodePayload(nil, ValidateOptions{}); err != nil || reflect.TypeOf(p) != reflect.TypeFor[*SessionPing]() {
		t.Errorf("an absent payload of session.ping: %v %T", err, p)
	}
	ack, _ := Lookup(S2C, "ack")
	if err := ack.ValidatePayload(&Ack{}, NewValidator(), ValidateOptions{}); err != nil {
		t.Errorf("a server to client spec validates nothing: %v", err)
	}
	if _, err := (Spec{}).DecodePayload(nil, ValidateOptions{}); CodeOf(err) != CodeProtocolUnknownType {
		t.Errorf("a spec without payload: %v", err)
	}
}

// TestRegistryOneValidationPathPerType checks that the types that share a struct get the rules of
// their own type, and that the configured limits reach the validation.
func TestRegistryOneValidationPathPerType(t *testing.T) {
	own, peer := t03ID(1), t03ID(2)
	target := `"screenOwnerId":"` + own + `"`
	shape := t03Shape("pencil", "#00ff00", "0.01", `[{"x":0.1,"y":0.1},{"x":0.9,"y":0.9}]`)
	body := t03TextBody
	decode := func(typ MessageType, payload string, o ValidateOptions) error {
		s, ok := Lookup(C2S, typ)
		if !ok {
			t.Fatalf("%s not registered", typ)
		}
		_, err := s.DecodePayload(json.RawMessage(payload), o)
		return err
	}
	type tc struct {
		typ     MessageType
		payload string
		opts    ValidateOptions
		code    ErrorCode
		field   string
	}
	for _, c := range []tc{
		// restore needs the drawer, create ignores it
		{"annotate.shape.create", `{` + target + `,"annotationId":"s:1","shape":` + shape + `}`, ValidateOptions{}, "", ""},
		{"annotate.shape.restore", `{` + target + `,"annotationId":"s:1","shape":` + shape + `}`, ValidateOptions{}, CodeProtocolInvalidPayload, "/payload/drawerId"},
		{"annotate.shape.restore", `{` + target + `,"annotationId":"s:1","shape":` + shape + `,"drawerId":"` + peer + `"}`, ValidateOptions{}, "", ""},
		{"annotate.text.restore", `{` + target + `,"annotationId":"t:1","text":` + body + `}`, ValidateOptions{}, CodeProtocolInvalidPayload, "/payload/drawerId"},
		{"annotate.text.restore", `{` + target + `,"annotationId":"t:1","text":` + body + `,"drawerId":"` + peer + `"}`, ValidateOptions{}, "", ""},
		{"annotate.text.create", `{` + target + `,"annotationId":"t:1","text":` + body + `}`, ValidateOptions{}, "", ""},
		{"annotate.text.update", `{` + target + `,"annotationId":"t:1","text":` + body + `}`, ValidateOptions{}, "", ""},
		// the draft may be empty, create and update may not
		{"annotate.text.draft", `{` + target + `,"annotationId":"t:1","text":` + t03TextWith("text", `""`) + `}`, ValidateOptions{}, "", ""},
		{"annotate.text.create", `{` + target + `,"annotationId":"t:1","text":` + t03TextWith("text", `""`) + `}`, ValidateOptions{}, CodeProtocolInvalidPayload, "/payload/text/text"},
		{"annotate.text.update", `{` + target + `,"annotationId":"t:1","text":` + t03TextWith("text", `""`) + `}`, ValidateOptions{}, CodeProtocolInvalidPayload, "/payload/text/text"},
		// the limits of the configuration
		{"file.meta", `{"transferId":"` + t03TransferID(5) + `","meta":{"name":"a.txt","size":3000,"mime":"text/plain"}}`, ValidateOptions{}, "", ""},
		{"file.meta", `{"transferId":"` + t03TransferID(5) + `","meta":{"name":"a.txt","size":3000,"mime":"text/plain"}}`, ValidateOptions{FileBytesMax: 2000}, CodeFileTooLarge, "/payload/meta/size"},
		{"translate.request", `{"text":"` + repeatStr("a", 50) + `","targetLanguage":"en"}`, ValidateOptions{}, "", ""},
		{"translate.request", `{"text":"` + repeatStr("a", 50) + `","targetLanguage":"en"}`, ValidateOptions{TranslateCharsMax: 40}, CodeProtocolInvalidPayload, "/payload/text"},
		{"ai.request", `{"prompt":"hi","excerpt":[{"peerId":"` + peer + `","text":"a","at":1},{"peerId":"` + peer + `","text":"b","at":2}]}`, ValidateOptions{}, "", ""},
		{"ai.request", `{"prompt":"hi","excerpt":[{"peerId":"` + peer + `","text":"a","at":1},{"peerId":"` + peer + `","text":"b","at":2}]}`, ValidateOptions{AIExcerptLinesMax: 1}, CodeProtocolInvalidPayload, "/payload/excerpt"},
	} {
		err := decode(c.typ, c.payload, c.opts)
		body := BodyOf(err)
		switch {
		case c.code == "" && err != nil:
			t.Errorf("%s %s: unexpected %v", c.typ, c.payload[:40], err)
		case c.code != "" && (err == nil || body.Code != c.code || body.Field != c.field):
			t.Errorf("%s %s: got %v, want %s at %s", c.typ, c.payload[:40], err, c.code, c.field)
		}
	}
	// The wrappers refuse a payload of the wrong struct instead of panicking.
	s, _ := Lookup(C2S, "annotate.shape.restore")
	if err := s.ValidatePayload(&PollVote{}, NewValidator(), ValidateOptions{}); CodeOf(err) != CodeInternal {
		t.Errorf("payload of the wrong type: %v", err)
	}
	// ValidateOptions: zero is the default.
	if (ValidateOptions{}).fileBytes() != FileBytesMaxDefault || (ValidateOptions{}).excerptLines() != AIExcerptLinesMaxDefault || (ValidateOptions{}).translateChars() != TranslateCharsMaxDefault {
		t.Error("zero ValidateOptions are not the defaults")
	}
}

// ---- maximum valid payloads through DecodeEnvelopeFor ----

// registryPoints builds the JSON of n points with 19-character coordinates (the worst case of the
// annotation limits, see sealable_body.go).
func registryPoints(n int) string {
	pt := `{"x":0.12345678901234567,"y":0.12345678901234567}`
	return "[" + strings.TrimSuffix(repeatStr(pt+",", n), ",") + "]"
}

// registrySealedOfSize is a well-formed Sealed wrapper whose JSON is exactly size bytes.
func registrySealedOfSize(size int) string {
	const frame = `{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":""}`
	return `{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"` + repeatStr("A", size-len(frame)) + `"}`
}

func registryTokens(t *testing.T, raw string) int {
	t.Helper()
	sh, err := scanJSONShape([]byte(raw), DecodeLimits{})
	if err != nil {
		t.Fatal(err)
	}
	return sh.Tokens
}

func TestRegistryMaximumWhiteboardUpsert(t *testing.T) {
	upsert := func(object string) []byte {
		return registryFrame("wb.object.upsert", registryBreakoutRoom, "", `{"objectId":"`+repeatStr("o", 200)+`","object":`+object+`}`)
	}
	// A sealed object at the 512 KiB limit: the envelope is within 640 KiB.
	sealed := registrySealedOfSize(WbObjectMaxBytes)
	frame := upsert(sealed)
	if len(frame) <= WbObjectMaxBytes || len(frame) > WbUpsertEnvelopeMaxBytes {
		t.Fatalf("frame of %d B", len(frame))
	}
	if _, err := registryDecode(t, frame); err != nil {
		t.Errorf("sealed object at the limit: %v", err)
	}
	// A plaintext object with as many tokens as the object limit allows: path commands at the
	// item limit (8 tokens each) and numbers elsewhere. The default budget would refuse it.
	path := `["C",1,2,3,4,5,6]`
	base := `{"type":"path","path":[` + strings.TrimSuffix(repeatStr(path+",", WbObjectItemsMax), ",") + `],"pad":[`
	need := WbObjectTokensMax - registryTokens(t, base+`]}`)
	object := base + strings.TrimSuffix(repeatStr("1,", need), ",") + `]}`
	if got := registryTokens(t, object); got != WbObjectTokensMax {
		t.Fatalf("object of %d tokens, want %d", got, WbObjectTokensMax)
	}
	if len(object) > WbObjectMaxBytes {
		t.Fatalf("object of %d B", len(object))
	}
	frame = upsert(object)
	if registryTokens(t, string(frame)) <= DefaultJSONTokensMax {
		t.Fatal("the frame does not exceed the default token budget")
	}
	if _, err := DecodeEnvelopeFor(frame, func(MessageType) (int, DecodeLimits, bool) {
		return WbUpsertEnvelopeMaxBytes, DefaultDecodeLimits, true
	}); CodeOf(err) != CodeProtocolBadJSON {
		t.Errorf("the default token budget should refuse the object: %v", err)
	}
	if _, err := registryDecode(t, frame); err != nil {
		t.Errorf("object at the token limit: %v", err)
	}
	// An object nested to WbObjectDepthMax levels (itself is level 1).
	nested := `{"type":"rect"`
	for range WbObjectDepthMax - 1 {
		nested += `,"n":{"k":1`
	}
	nested += repeatStr("}", WbObjectDepthMax-1) + `}`
	if got := jsonDepth(t, nested); got != WbObjectDepthMax {
		t.Fatalf("nested object has depth %d", got)
	}
	frame = upsert(nested)
	if got := jsonDepth(t, string(frame)); got != WbUpsertDepthMax {
		t.Fatalf("frame has depth %d, want %d", got, WbUpsertDepthMax)
	}
	if _, err := registryDecode(t, frame); err != nil {
		t.Errorf("object at the depth limit: %v", err)
	}
	// One level more than the budget is bad JSON, one byte more than 640 KiB is too large.
	_, err := registryDecode(t, upsert(`{"d":`+nested+`}`))
	if CodeOf(err) != CodeProtocolBadJSON {
		t.Errorf("depth over the budget: %v", err)
	}
	// An object over its own token limit passes the envelope budget (which has a margin) and is
	// refused by the validation; a frame over the envelope budget is bad JSON.
	overObject := `{"type":"rect","d":[` + repeatStr("1,", WbObjectTokensMax) + `1]}`
	if _, err := registryDecode(t, upsert(overObject)); CodeOf(err) != CodeProtocolInvalidPayload {
		t.Errorf("object over its token limit: %v", err)
	}
	overEnvelope := `{"type":"rect","d":[` + repeatStr("1,", WbUpsertTokensMax) + `1]}`
	if _, err := registryDecode(t, upsert(overEnvelope)); CodeOf(err) != CodeProtocolBadJSON {
		t.Errorf("tokens over the envelope budget: %v", err)
	}
	if _, err := registryDecode(t, registryFrame("wb.object.upsert", "r", "", `{"objectId":"o","object":`+registrySealedOfSize(WbUpsertEnvelopeMaxBytes)+`}`)); CodeOf(err) != CodeProtocolTooLarge {
		t.Errorf("envelope over 640 KiB: %v", err)
	}
	// The other whiteboard types keep the default budget.
	if _, err := registryDecode(t, registryFrame("wb.object.remove", "r", "", `{"objectId":"o","pad":"`+repeatStr("a", DefaultMessageMaxBytes)+`"}`)); CodeOf(err) != CodeProtocolTooLarge {
		t.Errorf("wb.object.remove over 64 KiB: %v", err)
	}
}

// jsonDepth is the deepest nesting of a JSON text.
func jsonDepth(t *testing.T, raw string) int {
	t.Helper()
	sh, err := scanJSONShape([]byte(raw), DecodeLimits{})
	if err != nil {
		t.Fatal(err)
	}
	return sh.MaxDepth
}

func TestRegistryMaximumAnnotationShapes(t *testing.T) {
	own := t03ID(1)
	target := `"screenOwnerId":"` + own + `"`
	points := registryPoints(2048)
	plainShape := `{"tool":"pencil","color":"#00ff00","width":0.01,"points":` + points + `}`
	for _, c := range []struct {
		typ     MessageType
		payload string
	}{
		{"annotate.shape.create", `{` + target + `,"annotationId":"s:1","shape":` + plainShape + `}`},
		{"annotate.shape.restore", `{` + target + `,"annotationId":"s:1","drawerId":"` + t03ID(2) + `","shape":` + plainShape + `}`},
		{"annotate.shape.move", `{` + target + `,"annotationId":"s:1","points":` + points + `}`},
		{"annotate.shape.create", `{` + target + `,"annotationId":"s:1","shape":` + registrySealedOfSize(AnnotateShapeMaxBytes) + `}`},
		{"annotate.shape.move", `{` + target + `,"annotationId":"s:1","points":` + registrySealedOfSize(AnnotateShapeMaxBytes) + `}`},
	} {
		frame := registryFrame(string(c.typ), registryBreakoutRoom, "", c.payload)
		if len(frame) > AnnotateShapeEnvelopeMaxBytes {
			t.Fatalf("%s: frame of %d B over %d", c.typ, len(frame), AnnotateShapeEnvelopeMaxBytes)
		}
		if strings.Contains(c.payload, `"x"`) && registryTokens(t, string(frame)) <= DefaultJSONTokensMax {
			t.Fatalf("%s: the frame does not need more than the default token budget", c.typ)
		}
		if _, err := registryDecode(t, frame); err != nil {
			t.Errorf("%s: %v", c.typ, err)
		}
	}
	// 2049 points need more tokens than the budget; the sealed limit plus one byte is too large.
	if _, err := registryDecode(t, registryFrame("annotate.shape.move", "r", "", `{`+target+`,"annotationId":"s:1","points":`+registryPoints(2049)+`}`)); err == nil {
		t.Error("2049 points were accepted")
	}
	if _, err := registryDecode(t, registryFrame("annotate.shape.create", "r", "", `{`+target+`,"annotationId":"s:1","shape":`+registrySealedOfSize(AnnotateShapeEnvelopeMaxBytes)+`}`)); CodeOf(err) != CodeProtocolTooLarge {
		t.Errorf("shape envelope over its limit: %v", err)
	}
	// The other annotation types keep the default budget: a 64 KiB frame is refused for a text.
	if _, err := registryDecode(t, registryFrame("annotate.text.create", "r", "", `{`+target+`,"annotationId":"t:1","text":`+registrySealedOfSize(DefaultMessageMaxBytes)+`}`)); CodeOf(err) != CodeProtocolTooLarge {
		t.Errorf("text over 64 KiB: %v", err)
	}
}

func TestRegistryMaximumTranscribeAndIce(t *testing.T) {
	audio := repeatStr("A", TranscribeAudioMaxChars)
	payload := `{"audio":"` + audio + `","mimeType":"audio/webm;codecs=opus","language":"zh-Hant-TW","durationMs":` + strconv.Itoa(TranscribeDurationMaxMs) + `}`
	frame := registryFrame("transcribe.request", registryBreakoutRoom, "", payload)
	if len(frame) <= TranscribeAudioMaxChars || len(frame) > TranscribeEnvelopeMaxBytes || len(frame) > EnvelopeMaxBytes {
		t.Fatalf("frame of %d B", len(frame))
	}
	if _, err := registryDecode(t, frame); err != nil {
		t.Errorf("1 MiB of audio: %v", err)
	}
	if _, err := registryDecode(t, registryFrame("transcribe.request", "r", "", strings.Replace(payload, audio, audio+repeatStr("A", TranscribeEnvelopeOverhead), 1))); CodeOf(err) != CodeProtocolTooLarge {
		t.Errorf("audio over the envelope limit: %v", err)
	}
	// webrtc.ice at its maximum: 1024-byte candidate, 32-byte mid, 256-byte username fragment, longest room id.
	ice := `{"gen":4294967295,"candidate":"` + repeatStr("c", ICECandidateMaxLen) + `","sdpMid":"` + repeatStr("m", MidMaxLen) + `","sdpMLineIndex":65535,"usernameFragment":"` + repeatStr("u", ICEUsernameFragMaxLen) + `"}`
	frame = registryFrame("webrtc.ice", registryBreakoutRoom, t03ID(9), ice)
	if len(frame) > WebRTCIceEnvelopeMaxBytes {
		t.Fatalf("largest ICE frame of %d B does not fit %d B", len(frame), WebRTCIceEnvelopeMaxBytes)
	}
	if _, err := registryDecode(t, frame); err != nil {
		t.Errorf("largest ICE message: %v", err)
	}
	if _, err := registryDecode(t, registryFrame("webrtc.ice", "r", t03ID(9), `{"gen":1,"candidate":"`+repeatStr("c", WebRTCIceEnvelopeMaxBytes)+`"}`)); CodeOf(err) != CodeProtocolTooLarge {
		t.Errorf("ICE over 2 KiB: %v", err)
	}
	// An SDP at its limit still fits the default 64 KiB budget of webrtc.offer.
	sdp := "v=0\r\n" + repeatStr("a", SDPMaxBytes-len("v=0\r\n"))
	if _, err := registryDecode(t, registryFrame("webrtc.offer", registryBreakoutRoom, t03ID(9), `{"gen":1,"sdp":"`+strings.NewReplacer("\r", `\r`, "\n", `\n`).Replace(sdp)+`","transceivers":{"0":"mic"}}`)); err != nil {
		t.Errorf("SDP at the limit: %v", err)
	}
	// Every other type is refused above 64 KiB, whatever its payload.
	if _, err := registryDecode(t, registryFrame("chat.room_emoji", "r", "", `{"emoji":"x","pad":"`+repeatStr("a", DefaultMessageMaxBytes)+`"}`)); CodeOf(err) != CodeProtocolTooLarge {
		t.Errorf("default limit: %v", err)
	}
	// An unknown type, and a server-only type, are unknown to the client direction.
	for _, typ := range []string{"no.such", "ack", "session.welcome"} {
		if _, err := registryDecode(t, registryFrame(typ, "", "", `{}`)); CodeOf(err) != CodeProtocolUnknownType {
			t.Errorf("%s: %v", typ, err)
		}
	}
}

// ---- drift against the specification ----

// specRow is one row of the table of 02 section 5.1.
type specRow struct {
	n                                   int
	typ                                 MessageType
	dir, class, auth, rate, retry, e2ee string
	c2s, s2c                            bool
	c2sClass, s2cClass                  Class
	authLevel                           AuthLevel
	retryFlag, drop                     bool
	sealed                              []string
}

var (
	specCellsRE   = regexp.MustCompile("`([^`]+)`")
	specBoldRE    = regexp.MustCompile(`\*\*([a-z]+)\*\*`)
	specRateRE    = regexp.MustCompile(`^(\d+)\s*/\s*(\d+)?(s|min),\s*(\d+)`)
	specBucketRE  = regexp.MustCompile(`\(([a-z ]+?)(?:, shared)?\)`)
	specPerConnRE = regexp.MustCompile(`^(\d+) per conn`)
)

// parseSpecTable reads the table of 02 section 5.1.
func parseSpecTable(t *testing.T, markdown string) (rows []specRow, count int) {
	t.Helper()
	start := strings.Index(markdown, "### 5.1 Summary of all signaling types")
	if start < 0 {
		t.Fatal("section 5.1 not found")
	}
	section := markdown[start:]
	if end := strings.Index(section, "### 5.2"); end > 0 {
		section = section[:end]
	}
	if m := regexp.MustCompile(`(\d+) type names`).FindStringSubmatch(section); m != nil {
		count, _ = strconv.Atoi(m[1])
	}
	for _, line := range strings.Split(section, "\n") {
		if !strings.HasPrefix(line, "| ") {
			continue
		}
		cells := strings.Split(line, "|")
		if len(cells) < 10 {
			continue
		}
		cells = cells[1 : len(cells)-1]
		n, err := strconv.Atoi(strings.TrimSpace(cells[0]))
		if err != nil {
			continue // header and separator
		}
		r := specRow{n: n}
		var tok []string
		if m := specCellsRE.FindStringSubmatch(cells[1]); m != nil {
			r.typ = MessageType(m[1])
		}
		r.dir, r.class, r.auth, r.rate = strings.TrimSpace(cells[2]), strings.TrimSpace(cells[3]), strings.TrimSpace(cells[4]), strings.TrimSpace(cells[5])
		r.retry, r.e2ee = strings.TrimSpace(cells[6]), strings.TrimSpace(cells[7])
		r.c2s = strings.Contains(r.dir, "C→S") || strings.Contains(r.dir, "C→C")
		r.s2c = strings.Contains(r.dir, "S→") || strings.Contains(r.dir, "C→C")
		tok = regexp.MustCompile(`[a-z]+`).FindAllString(r.class, -1)
		if slices.Contains(tok, "req") {
			r.c2sClass = ClassRequest
		} else if slices.Contains(tok, "evt") {
			r.c2sClass = ClassEvent
		}
		r.s2cClass = ClassPush
		if slices.Contains(tok, "resp") {
			r.s2cClass = ClassResponse
		}
		r.authLevel = specAuthLevel(r.auth)
		r.retryFlag = r.retry == "yes"
		r.drop = strings.Contains(r.rate, "Drop")
		for _, m := range specBoldRE.FindAllStringSubmatch(r.e2ee, -1) {
			r.sealed = append(r.sealed, m[1])
		}
		rows = append(rows, r)
	}
	return rows, count
}

// specAuthLevel maps the Auth cell to the coarse level of the registry: the text in parentheses is
// a refinement, and every "owner(x)" level is a member that the hub checks further.
func specAuthLevel(cell string) AuthLevel {
	s := strings.TrimSpace(regexp.MustCompile(`\([^)]*\)`).ReplaceAllString(cell, ""))
	switch {
	case s == "—" || s == "":
		return AuthNone
	case strings.HasPrefix(s, "owner"):
		return AuthMember
	}
	switch strings.Split(s, " ")[0] {
	case "pre":
		return AuthPre
	case "session":
		return AuthSession
	case "member,":
		return AuthLobbyOrMember
	case "member":
		return AuthMember
	case "presenter":
		return AuthPresenter
	case "host":
		return AuthHost
	}
	return AuthNone
}

// specRate reads a Rate cell. A cell that only names a bucket ("lobby", "room ctl") is a reference to
// the row that defines it; "—" is no limit (server to client).
func specRate(cell string, defined map[string]rateRule) (r rateRule, ok bool) {
	cell = strings.TrimSpace(strings.SplitN(cell, "— Drop", 2)[0])
	cell = strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(strings.ReplaceAll(cell, "per target", ""), "+ bytes", ""), "+ attempt limiter", ""))
	if cell == "—" || cell == "" {
		return rateRule{}, true
	}
	if m := specPerConnRE.FindStringSubmatch(cell); m != nil {
		n, _ := strconv.Atoi(m[1])
		return rateRule{burst: n}, true
	}
	if m := specRateRE.FindStringSubmatch(cell); m != nil {
		n, _ := strconv.ParseFloat(m[1], 64)
		burst, _ := strconv.Atoi(m[4])
		var r rateRule
		switch m[3] {
		case "min":
			r = perMin(n, burst)
		case "s":
			div := 1.0
			if m[2] != "" {
				div, _ = strconv.ParseFloat(m[2], 64)
			}
			r = rateRule{rate: n / div, burst: burst}
		}
		if b := specBucketRE.FindStringSubmatch(cell); b != nil {
			r.bucket = strings.ReplaceAll(b[1], " ", "_")
			defined[r.bucket] = r
		}
		return r, true
	}
	name := strings.ReplaceAll(cell, " ", "_")
	if r, ok := defined[name]; ok {
		return r, true
	}
	return rateRule{}, false
}

func TestRegistryMatchesSpecTable(t *testing.T) {
	dir := os.Getenv("AEDES_SPEC_DIR")
	if dir == "" {
		t.Skip("AEDES_SPEC_DIR is not set")
	}
	raw, err := os.ReadFile(filepath.Join(dir, "02-SIGNALING-PROTOCOL.md")) // #nosec G304 -- test input from a directory the developer names
	if err != nil {
		t.Skipf("specification not readable: %v", err)
	}
	rows, count := parseSpecTable(t, string(raw))
	if len(rows) != 110 || count != 110 {
		t.Fatalf("parsed %d rows and the text says %d type names, want 110", len(rows), count)
	}
	seen := map[MessageType]int{}
	defined := map[string]rateRule{}
	for _, r := range rows {
		seen[r.typ]++
		if seen[r.typ] > 1 {
			t.Errorf("row %d: %s appears twice in the table", r.n, r.typ)
		}
		c, hasC := Lookup(C2S, r.typ)
		s, hasS := Lookup(S2C, r.typ)
		if hasC != r.c2s || hasS != r.s2c {
			t.Errorf("row %d %s (%s): registered c2s=%v s2c=%v, table says c2s=%v s2c=%v", r.n, r.typ, r.dir, hasC, hasS, r.c2s, r.s2c)
		}
		rule, ok := specRate(r.rate, defined)
		if !ok {
			t.Errorf("row %d %s: cannot read the rate cell %q", r.n, r.typ, r.rate)
		}
		if hasC {
			if c.Class != r.c2sClass {
				t.Errorf("row %d %s: class %s, table %q", r.n, r.typ, c.Class, r.class)
			}
			if c.Auth != r.authLevel {
				t.Errorf("row %d %s: auth %s, table %q", r.n, r.typ, c.Auth, r.auth)
			}
			got := rateRule{c.Bucket, c.Rate, c.Burst}
			if got != rule {
				t.Errorf("row %d %s: rate %+v, table %q = %+v", r.n, r.typ, got, r.rate, rule)
			}
			if c.Retry != r.retryFlag {
				t.Errorf("row %d %s: retry %v, table %q", r.n, r.typ, c.Retry, r.retry)
			}
		}
		for dirName, sp := range map[string]Spec{"c2s": c, "s2c": s} {
			if (dirName == "c2s" && !hasC) || (dirName == "s2c" && !hasS) {
				continue
			}
			if sp.Droppable != r.drop {
				t.Errorf("row %d %s %s: droppable %v, table %q", r.n, r.typ, dirName, sp.Droppable, r.rate)
			}
			var firsts []string
			for _, p := range sp.E2EE {
				firsts = append(firsts, strings.Split(strings.TrimPrefix(p, "/"), "/")[0])
			}
			if !slices.Equal(firsts, r.sealed) {
				t.Errorf("row %d %s %s: sealed fields %v, table %q", r.n, r.typ, dirName, firsts, r.e2ee)
			}
		}
		if hasS && !hasC && s.Class != r.s2cClass {
			t.Errorf("row %d %s: class %s, table %q", r.n, r.typ, s.Class, r.class)
		}
		if hasS && hasC && s.Class != ClassPush {
			t.Errorf("row %d %s: the delivered copy of a client message is a push, got %s", r.n, r.typ, s.Class)
		}
	}
	for _, typ := range registeredTypes() {
		if seen[typ] != 1 {
			t.Errorf("%s is registered but has no row in the table", typ)
		}
	}
	// Section 4.6: the relays replayed after a resume.
	text := string(raw)
	i := strings.Index(text, "buffered **relays** (")
	if i < 0 {
		t.Fatal("the list of relays of section 4.6 was not found")
	}
	list := text[i : i+strings.Index(text[i:], ")")+1]
	var patterns []string
	for _, m := range specCellsRE.FindAllStringSubmatch(list, -1) {
		patterns = append(patterns, m[1])
	}
	wantRelay := map[MessageType]bool{}
	for _, s := range Specs(S2C) {
		for _, p := range patterns {
			match := p == string(s.Type) || (strings.HasSuffix(p, ".*") && strings.HasPrefix(string(s.Type), strings.TrimSuffix(p, "*")))
			if !match {
				continue
			}
			c, hasC := Lookup(C2S, s.Type)
			switch {
			case strings.HasPrefix(p, "moderation"): // "targeted moderation.*": the actions that name a target
				match = hasC && c.Target != TargetNone && s.Type != "moderation.kick"
			case strings.HasPrefix(p, "ai"): // "ai.* for the requester": the stream, not the policy
				match = s.Type != "ai.policy"
			}
			if match {
				wantRelay[s.Type] = true
			}
		}
	}
	for _, s := range Specs(S2C) {
		if s.Relay != wantRelay[s.Type] {
			t.Errorf("%s: relay %v, section 4.6 says %v", s.Type, s.Relay, wantRelay[s.Type])
		}
	}
	// Section 3.3: the ack timeouts that differ from the 10 s default.
	for typ, want := range map[MessageType]time.Duration{"room.join": 20 * time.Second, "wb.snapshot.get": 15 * time.Second,
		"translate.request": 30 * time.Second, "transcribe.request": 35 * time.Second, "ai.request": 10 * time.Second, "poll.vote": 10 * time.Second} {
		if s, _ := Lookup(C2S, typ); s.AckTimeout() != want {
			t.Errorf("%s: timeout %v, section 3.3 says %v", typ, s.AckTimeout(), want)
		}
	}
	// Section 1.5: the sizes that differ from the 64 KiB default.
	for typ, want := range map[MessageType]int{"wb.object.upsert": 640 << 10, "webrtc.ice": 2 << 10, "webrtc.offer": DefaultMessageMaxBytes, "webrtc.answer": DefaultMessageMaxBytes} {
		if s, _ := Lookup(C2S, typ); s.EnvelopeMaxBytes() != want {
			t.Errorf("%s: limit %d, section 1.5 says %d", typ, s.EnvelopeMaxBytes(), want)
		}
	}
}

// TestRegistrySpecTableParserDetectsDrift runs the table parser on a small table so that the
// drift test does its job: a changed cell must change the parsed expectation.
func TestRegistrySpecTableParserDetectsDrift(t *testing.T) {
	md := "### 5.1 Summary of all signaling types\n\n110 type names.\n\n| # | Type | Dir | Class | Auth | Rate | Retry | E2EE | Replaces |\n|---|---|---|---|---|---|---|---|---|\n" +
		"| 1 | `a.b` | C→S | req | pre | 1 per conn | no | — | x |\n" +
		"| 2 | `a.c` | C→S, S→target | req | owner(x) or presenter | 10/s, 20 (lobby) | yes | **body** | x |\n" +
		"| 3 | `a.d` | C→S | req | member, lobby | lobby | yes | — | x |\n" +
		"| 4 | `a.e` | C→C | evt | member | 40/s, 40 — Drop | no | **objects** | x |\n" +
		"| 5 | `a.f` | S→C | resp/push | — | — | — | — | x |\n" +
		"| 6 | `a.g` | C→S | req | presenter | 6/min, 3 | no | — (warned) | x |\n" +
		"| 7 | `a.h` | C→S | evt | member | 1/5s, 3 per target | no | — | x |\n" +
		"\n### 5.2 next\n"
	rows, count := parseSpecTable(t, md)
	if len(rows) != 7 || count != 110 {
		t.Fatalf("%d rows, count %d", len(rows), count)
	}
	defined := map[string]rateRule{}
	wantRates := []rateRule{{"", 0, 1}, {"lobby", 10, 20}, {"lobby", 10, 20}, {"", 40, 40}, {}, {"", 0.1, 3}, {"", 0.2, 3}}
	wantAuth := []AuthLevel{AuthPre, AuthMember, AuthLobbyOrMember, AuthMember, AuthNone, AuthPresenter, AuthMember}
	for i, r := range rows {
		got, ok := specRate(r.rate, defined)
		if !ok || got != wantRates[i] || r.authLevel != wantAuth[i] {
			t.Errorf("row %d: rate %+v ok=%v auth %s", r.n, got, ok, r.authLevel)
		}
	}
	if !rows[1].c2s || !rows[1].s2c || rows[0].s2c || !rows[3].c2s || !rows[3].s2c || rows[4].c2s || !rows[4].s2c {
		t.Error("directions misparsed")
	}
	if rows[0].c2sClass != ClassRequest || rows[3].c2sClass != ClassEvent || rows[4].s2cClass != ClassResponse || rows[1].s2cClass != ClassPush {
		t.Error("classes misparsed")
	}
	if !rows[1].retryFlag || rows[0].retryFlag || !rows[3].drop || rows[1].drop || !slices.Equal(rows[1].sealed, []string{"body"}) || len(rows[5].sealed) != 0 {
		t.Error("flags misparsed")
	}
}

// TestRegistryErrorsDoNotEchoInput keeps the message of a failed decode free of the payload.
func TestRegistryErrorsDoNotEchoInput(t *testing.T) {
	s, _ := Lookup(C2S, "poll.vote")
	_, err := s.DecodePayload(json.RawMessage(`{"pollId":"SECRET-VALUE"}`), ValidateOptions{})
	var ce *CodedError
	if !errors.As(err, &ce) || bytes.Contains([]byte(ce.Error()), []byte("SECRET")) {
		t.Errorf("error %v", err)
	}
	_ = fmt.Sprint(ce)
}

func TestRegistryLookupAndSpecsDoNotExposeTheRegistry(t *testing.T) {
	s, _ := Lookup(C2S, "chat.relay")
	s.E2EE[0] = "/changed"
	if g, _ := Lookup(C2S, "chat.relay"); g.E2EE[0] != "/body" {
		t.Error("Lookup shares E2EE with the registry")
	}
	j, _ := Lookup(C2S, "room.join")
	j.Responses[0] = "x"
	for _, sp := range Specs(C2S) {
		if sp.Type == "room.join" {
			if sp.Responses[0] != "room.joined" {
				t.Error("Lookup shares Responses with the registry")
			}
			sp.Responses[0] = "y"
		}
	}
	if g, _ := Lookup(C2S, "room.join"); g.Responses[0] != "room.joined" {
		t.Error("Specs shares Responses with the registry")
	}
}

// TestRegistryTargetRuleOfEveryClientType lists the rule of targetPeerId of each client type; a new type
// without a row fails.
func TestRegistryTargetRuleOfEveryClientType(t *testing.T) {
	req, opt := TargetRequired, TargetOptional
	want := map[MessageType]TargetRule{
		"lobby.accept": req, "lobby.reject": req,
		"moderation.mute": opt, "moderation.hide": opt, "moderation.stop_screen": opt, "moderation.noise_suppression": opt,
		"moderation.kick": req, "moderation.ban": req, "moderation.role.set": req,
		"webrtc.offer": req, "webrtc.answer": req, "webrtc.ice": req, "webrtc.restart": req,
		"chat.relay": opt, "caption.consent": req,
		"file.meta": opt, "file.abort": opt, "file.receive_abort": req,
		"player.open": opt, "player.close": opt,
		"geo.request": req, "geo.grant": req, "geo.deny": req,
		"breakout.move": req,
	}
	for _, s := range Specs(C2S) {
		if s.Target != want[s.Type] { // a type absent from the table must be TargetNone
			t.Errorf("%s: target %s, want %s", s.Type, s.Target, want[s.Type])
		}
		delete(want, s.Type)
	}
	for typ := range want {
		t.Errorf("%s in the table is not a client type", typ)
	}
}
