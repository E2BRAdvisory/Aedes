package main

import (
	"strings"
	"sync"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/room"
	"github.com/E2BRAdvisory/aedes/backend/internal/webhook"
)

// facts.go is the real source of what the room events do not carry about a joining peer (P2-T26): the profile
// the browser declared and the client address, for the `join` webhook, the first-join email and the geo lookup
// (attachPeers). It is fed by the PeerJoined event itself, which carries an immutable copy of the member as the
// join committed it (room.PeerJoined.Member).
//
// Why the event and not RoomManager.Member: the event reaches the consumers asynchronously (the manager's event
// queue and delivery goroutine), and a peer that joins and leaves at once is gone from the member snapshot by
// then. The profile is held from the moment the fan-out takes the event until every consumer has handled it, and
// dropped right after: the store holds at most the one peer the delivery goroutine is working on, so it cannot
// grow and keeps nothing about a peer that has left.

// factKey identifies a membership: peer ids are UUIDs, the room only disambiguates.
type factKey struct {
	room room.RoomID
	peer room.PeerID
}

// joinFacts holds the profile of the PeerJoined event being delivered.
type joinFacts struct {
	mu sync.Mutex
	m  map[factKey]room.MemberInfo
}

func newJoinFacts() *joinFacts { return &joinFacts{m: map[factKey]room.MemberInfo{}} }

func (j *joinFacts) hold(e room.PeerJoined) {
	j.mu.Lock()
	j.m[factKey{e.Room(), e.Peer}] = e.Member
	j.mu.Unlock()
}

func (j *joinFacts) release(e room.PeerJoined) {
	j.mu.Lock()
	delete(j.m, factKey{e.Room(), e.Peer})
	j.mu.Unlock()
}

func (j *joinFacts) get(r room.RoomID, p room.PeerID) (room.MemberInfo, bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	mi, ok := j.m[factKey{r, p}]
	if ok && mi.Notify != nil { // a private copy of the pointee, as RoomManager.Member does
		v := *mi.Notify
		mi.Notify = &v
	}
	return mi, ok
}

// len is the number of held profiles (tests: the store must be empty once the event is handled).
func (j *joinFacts) len() int {
	j.mu.Lock()
	defer j.mu.Unlock()
	return len(j.m)
}

// memberSource implements webhookDirectory and peerFactsSource over the held profiles, falling back on the live
// member snapshot of the manager for a peer whose event did not come through the fan-out. Both lookups are
// pure reads of immutable data: safe from the sink goroutine, never blocking.
type memberSource struct {
	held *joinFacts
	// members is RoomManager.Member (nil: no fallback).
	members func(room.RoomID, room.PeerID) (room.MemberInfo, bool)
	// policy resolves the access policy of a room for room.created (nil: unknown).
	policy func() *auth.AccessPolicy
}

var (
	_ webhookDirectory = (*memberSource)(nil)
	_ peerFactsSource  = (*memberSource)(nil)
)

func (s *memberSource) member(r room.RoomID, p room.PeerID) (room.MemberInfo, bool) {
	if s.held != nil {
		if mi, ok := s.held.get(r, p); ok {
			return mi, true
		}
	}
	if s.members != nil {
		return s.members(r, p)
	}
	return room.MemberInfo{}, false
}

// PeerFacts implements peerFactsSource.
func (s *memberSource) PeerFacts(r room.RoomID, p room.PeerID) (peerFacts, bool) {
	mi, ok := s.member(r, p)
	if !ok {
		return peerFacts{}, false
	}
	return peerFacts{Name: mi.Name, OS: mi.Client.OS, Browser: mi.Client.Browser, IP: mi.IP, Notify: mi.Notify}, true
}

// PeerJoin implements webhookDirectory: the template of the `join` payload ([04] WebhookJoinData). The adapter
// fills timestamp, room_id, channel and peer_id, geo-IP adds peer_geo.
func (s *memberSource) PeerJoin(r room.RoomID, p room.PeerID) (webhook.JoinData, bool) {
	mi, ok := s.member(r, p)
	if !ok {
		return webhook.JoinData{}, false
	}
	d := webhook.JoinData{
		PeerUUID: mi.ClientUUID, PeerName: mi.Name, PeerAvatar: webhookAvatar(mi.Avatar),
		PeerRole: string(mi.Role), PeerPresenter: mi.Role.PresenterLevel(),
		PeerVideo: mi.Media.HasVideo, PeerAudio: mi.Media.HasAudio,
		PeerVideoStatus: mi.Media.Video, PeerAudioStatus: mi.Media.Audio, PeerScreenStatus: mi.Media.Screen,
		PeerHandStatus: mi.Media.Hand, PeerRecStatus: mi.Media.Rec, PeerPrivacyStatus: mi.Media.Privacy,
		PeerInfo: webhookPeerInfo(mi.Client),
	}
	return d, true
}

// RoomInfo implements webhookDirectory: the facts of room.created that the event does not carry. The parent of a
// breakout room comes from its id and the access policy from the configuration; the creator is not known when the
// hub is created (the first member joins afterwards), so created_by_peer_id stays empty.
func (s *memberSource) RoomInfo(r room.RoomID) (webhook.RoomCreatedData, bool) {
	d := webhook.RoomCreatedData{}
	if ref, ok := protocol.ParseBreakoutID(string(r)); ok {
		parent := ref.Main
		d.ParentRoomID = &parent
	}
	if s.policy != nil {
		if pol := s.policy(); pol != nil {
			d.AccessPolicy = accessPolicyName(pol.Resolve(string(r)).Modes)
		}
	}
	return d, true
}

// accessPolicyName is access_policy of room.created: one value of the enum of [04] (open, password, jwt, oidc), while the
// modes of a room are a composable any-of set. The rule: `open` when open is in the set (anyone may enter, whatever else is
// accepted), otherwise the first of password, jwt, oidc in that fixed order (the order of auth.ModeSet.Modes). A set with no
// mode (a room id that is not valid) is empty. The conflict between the composable modes and the single enum is [04]'s to
// resolve; this keeps the payload valid against the published schema.
func accessPolicyName(modes auth.ModeSet) string {
	if modes.Has(auth.ModeOpen) {
		return string(auth.ModeOpen)
	}
	if m := modes.Modes(); len(m) > 0 {
		return string(m[0])
	}
	return ""
}

// webhookAvatar is peer_avatar: an https URL travels as it is, a data: image is reduced to `true` (it can be tens of
// kilobytes: the receiver only needs to know that there is one), no avatar is `false`.
func webhookAvatar(avatar string) any {
	switch {
	case avatar == "":
		return false
	case strings.HasPrefix(avatar, "https://") || strings.HasPrefix(avatar, "http://"):
		return avatar
	default:
		return true
	}
}

// webhookPeerInfo is peer_info with the key names of MiroTalk ([04] PeerInfo): the declared "macOS 15.1" is split at
// its last space when what follows looks like a version. Nil when the browser declared nothing. Everything here is what the
// client declared at join (length-limited and normalised by protocol.PeerClient.Validate, never verified): the receiver of the
// webhook must treat it as informational, like the display name.
func webhookPeerInfo(c protocol.PeerClient) map[string]any {
	if c.OS == "" && c.Browser == "" && c.Device == "" {
		return nil
	}
	osName, osVersion := splitVersion(c.OS)
	browserName, browserVersion := splitVersion(c.Browser)
	return map[string]any{
		"osName": osName, "osVersion": osVersion, "browserName": browserName, "browserVersion": browserVersion,
		"isDesktopDevice": c.Device == protocol.DeviceDesktop,
		"isMobileDevice":  c.Device == protocol.DeviceMobile,
		"isTabletDevice":  c.Device == protocol.DeviceTablet,
	}
}

// splitVersion splits "Chrome 131" into ("Chrome", "131"); a string whose last word is not a version is a name only.
func splitVersion(s string) (name, version string) {
	i := strings.LastIndexByte(s, ' ')
	if i <= 0 || i == len(s)-1 || s[i+1] < '0' || s[i+1] > '9' {
		return s, ""
	}
	return s[:i], s[i+1:]
}
