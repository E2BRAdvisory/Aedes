package room

import (
	"encoding/json"
	"fmt"
	"sort"
	"time"
	"unicode"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The join pipeline (02 section 5.3.1, steps 1 to 17) and the leave.
//
// A JoinCmd runs steps 2 to 16 inside ONE command on the hub goroutine, in the normative
// order; step 1 (the room id grammar) belongs to the signaling router and step 17 (webhook,
// e-mail alert, geo lookup) to the event sink, fed by the PeerJoined event of the commit.
// Each step is a method returning nil (go on) or a *joinStop (the pipeline ends: a denial, a
// plain error, a parked join, or an answer the step already gave). The steps that later tasks
// fill are marked with their task: they are no-ops here, and their place in the order is fixed.
//
// Nothing in a step blocks: the policy evaluation, the breakout ticket check, the TURN
// credential and the apiToken are pure CPU, and every frame goes through the bounded queue
// of a connection. Slow work (bcrypt, P2-T11) parks the join and re-enters as a command.

// Deviation from 01 section 2.5 (spec conflict, resolved in favour of 02 section 5.3.1 step 5):
// 01 lets room import auth for the Principal and Role types only, but step 5 puts the policy
// evaluation (auth.Evaluate over a auth.RoomPolicy, the host-protection test on a room that is
// new) inside the one command that decides the join, and "new" is only known to the hub. room
// therefore uses auth for value types and pure functions, and nothing that does I/O: the
// allowed selectors are pinned by auth_surface_test.go, and depguard allows the import.

// breakoutReturnWindow is the grace after exp in which a ticket back to the main room is still
// accepted (02 section 5.3.1 step 3).
const breakoutReturnWindow = 10 * time.Minute

// joinState is one join in flight: the command and what the steps decided. A copy (without
// Reply and without the password) is kept for a lobby waiter, so that its admission (P2-T16)
// re-runs steps 5 to 13 on the same input.
type joinState struct {
	cmd JoinCmd

	// ticket is the verified breakout ticket (step 3), nil without one.
	ticket *auth.BreakoutClaims
	// admitted is set by the lobby admission: step 14 is skipped.
	admitted bool
	// passwordOK is set once the password of this join was verified (P2-T11): a re-run does not check it again.
	passwordOK bool
	// access remembers the runtime lock this join was verified against (access.go).
	access joinAccess

	principal auth.Principal
	// fresh: the room did not exist when the join was evaluated (see isFresh).
	fresh      bool
	name       string
	nameLocked bool
	role       protocol.Role
	becameHost bool
}

// joinStop ends the pipeline early.
type joinStop struct {
	denied *protocol.RoomDenied // a typed room.denied response
	err    *protocol.ErrorBody  // a plain failure (ack{ok:false})
	parked bool                 // the step kept the join (P2-T11): nothing is answered now
	done   bool                 // the step already answered (lobby.waiting)
}

func denyWith(reason protocol.DenyReason, detail string) *joinStop {
	return &joinStop{denied: &protocol.RoomDenied{Reason: reason, Detail: detail}}
}

func failWith(code protocol.ErrorCode, field, msg string) *joinStop {
	return &joinStop{err: &protocol.ErrorBody{Code: code, Message: msg, Field: field}}
}

// join is the JoinCmd handler.
func (h *hub) join(c JoinCmd) {
	if c.Session.Conn == nil || c.Session.PeerID == "" || c.Session.ID == "" {
		sendErr(c.Reply, errInternal) // a programming error of the caller, not a client fault
		return
	}
	if h.st.shuttingDown {
		sendErr(c.Reply, errShuttingDown) // the room is closing: whoever joined now would be closed a moment later
		return
	}
	c.Identity = c.Identity.Clone()
	h.runJoin(&joinState{cmd: c})
	h.lobbyDrainIfOff() // lobby.go: step 16, "lobby off with waiters: admit all"
}

// runJoin executes steps 2 to 16. The lobby admission (P2-T16) calls it again with admitted set.
func (h *hub) runJoin(jc *joinState) {
	steps := [...]func(*joinState) *joinStop{
		h.stepNotMember,      // 2
		h.stepTicket,         // 3
		h.stepPolicy,         // 4, 5
		h.stepTimeLimit,      // 6   (P2-T17)
		h.stepBan,            // 7   (P2-T15)
		h.stepStructures,     // 8   (breakout return state, P2-T19)
		h.stepName,           // 9
		h.stepRuntimePasswd,  // 10  (P2-T11)
		h.stepRole,           // 11
		h.stepJoinLock,       // 12  (P2-T11)
		h.stepMaxParticipant, // 13  (P2-T11)
		h.stepLobby,          // 14
		h.stepTimeLimitStart, // 15  (P2-T17)
	}
	for _, step := range steps {
		if s := step(jc); s != nil {
			h.stopJoin(jc, s)
			return
		}
	}
	h.commitJoin(jc) // 16 (17 is the PeerJoined event)
}

// stopJoin answers a join that ended before the commit.
func (h *hub) stopJoin(jc *joinState, s *joinStop) {
	switch {
	case s.parked || s.done:
	case s.denied != nil:
		h.answerDenied(jc, *s.denied)
	case s.err != nil:
		sendErr(jc.cmd.Reply, s.err)
	default:
		sendErr(jc.cmd.Reply, errInternal)
	}
}

// answer queues the typed response (ackOf = the join id) on the joiner's connection and completes the
// command. The pushes the request causes (after) are queued before the command is completed.
func (h *hub) answer(jc *joinState, typ protocol.MessageType, payload any, denied *protocol.RoomDenied, after ...func()) {
	c := &jc.cmd
	frame, err := h.encodeAck(typ, c.JoinID, payload)
	if err != nil {
		h.log.Error("join_response_encode", "type", string(typ), "err", err)
		sendErr(c.Reply, errInternal)
		return
	}
	if c.Remember != nil {
		c.Remember(frame)
	}
	// room.denied to an admitted waiter is its last word (a relay for the grace buffer, see lobbyReject).
	h.sendFrame(c.Session.Conn, OutboundFrame{Bytes: frame, Relay: denied != nil && jc.admitted})
	for _, f := range after {
		f()
	}
	send(c.Reply, Reply[JoinResult]{Value: JoinResult{Type: typ, Frame: frame, Peer: c.Session.PeerID, Denied: denied}})
}

func (h *hub) answerDenied(jc *joinState, d protocol.RoomDenied) {
	h.log.Debug("join_denied", "reason", string(d.Reason), "detail", d.Detail)
	h.answer(jc, "room.denied", d, &d)
}

// ---- steps ----

// stepNotMember is step 2: a session that is a member of this room, or waits in its lobby, is
// answered room.already_joined (the join is idempotent per session).
func (h *hub) stepNotMember(jc *joinState) *joinStop {
	sid := jc.cmd.Session.ID
	if h.memberOf(sid) != nil || h.waiterIndex(sid) >= 0 {
		return failWith(protocol.CodeRoomAlreadyJoined, "", "already a member of this room")
	}
	return nil
}

// stepTicket is step 3: the breakout ticket, when the join carries one (a sub-room takes only joins that carry one). Everything the ticket is
// bound to is checked here except the revocation list and the open-session check, which are
// breakout state (P2-T19, see ticketStillValid).
func (h *hub) stepTicket(jc *joinState) *joinStop {
	c := &jc.cmd
	deny := denyWith(protocol.DenyUnauthorized, "breakout_ticket")
	if c.Join.BreakoutTicket == "" {
		// A sub-room is entered with a ticket and only with a ticket (02 section 5.16: the id of a sub-room is a capability that
		// the move order hands to its owner; whoever learned it otherwise, a banned member that remembers it, a member of a
		// closed session, must not get in without the ticket the parent minted).
		if h.opts.Parent != nil {
			return deny
		}
		return nil
	}
	if h.tokens == nil {
		return deny // cannot verify: fail closed
	}
	claims, err := h.tokens.VerifyBreakoutTicket(c.Join.BreakoutTicket, breakoutReturnWindow)
	if err != nil {
		return deny
	}
	switch {
	case claims.Room != string(h.id):
		return deny
	case claims.Expired && claims.Room != claims.Main:
		return deny // the grace after exp is for the way back to the main room only
	case !claims.BoundTo(c.Session.ClientUUID):
		return deny
	case claims.Identity != "" && claims.Identity != c.Identity.Principal.Subject:
		return deny
	case !h.ticketStillValid(claims):
		return deny
	}
	jc.ticket = &claims
	return nil
}

// ticketStillValid is the state-dependent half of step 3 (breakout.go): the jti is not revoked and the
// sid is an open session (or the ended session of the main room inside the return window).
func (h *hub) ticketStillValid(c auth.BreakoutClaims) bool { return h.boTicketValid(c) }

// stepPolicy is steps 4 and 5: the identity of the connect ticket against the room policy. A
// valid breakout ticket stands in for the static password; nothing else is waived (the
// allow-list of the identity is a hard gate, auth.Evaluate).
func (h *hub) stepPolicy(jc *joinState) *joinStop {
	jc.principal = jc.cmd.Identity.Principal
	jc.fresh = h.isFresh()
	dec := auth.Evaluate(jc.principal, h.opts.Policy, jc.fresh)
	switch {
	case dec.Allow:
		return nil
	case dec.NeedPassword:
		if jc.ticket != nil || jc.passwordOK {
			return nil
		}
		return h.stepStaticPassword(jc, dec)
	}
	d, _ := dec.Denial()
	return &joinStop{denied: &d}
}

// stepStaticPassword is the static password mode (R13, P2-T11, access.go): the join is parked, the
// attempt limiter runs and the bcrypt worker pool compares the password, off the hub goroutine. A
// room that needs a password never opens without one (no pool or no limiter: the join is refused).
func (h *hub) stepStaticPassword(jc *joinState, dec auth.Decision) *joinStop {
	return h.accessStatic(jc, dec)
}

// stepTimeLimit is step 6 (P2-T17): the time limit of the room was reached.
func (h *hub) stepTimeLimit(jc *joinState) *joinStop { return h.timeLimitJoinGate(jc) }

// stepBan is step 7 (P2-T15): the ban list (clientUuid or authenticated identity; configured
// presenters, OIDC presenters and presenter tickets are exempt).
func (h *hub) stepBan(jc *joinState) *joinStop { return h.banJoin(jc) }

// stepStructures is step 8: the room structures. The hub of the room exists already (the manager
// created it); what is left is restoring the main-room state saved during a breakout session (breakout.go).
func (h *hub) stepStructures(jc *joinState) *joinStop {
	h.boRestoreMainState(jc)
	return nil
}

// stepName is step 9: the verified name of the identity wins, otherwise the requested one;
// with room.unique_names a requested name must be new among the members AND the lobby (verified
// names included).
//
// DECISION TO CONFIRM (W11): a locked, verified name is not checked for uniqueness. The client
// cannot change it, so room.name_taken would be a dead end (and anybody could squat the name of a
// verified user by joining first with it); 02 section 5.3.1 step 9 only says that the verified
// name wins. Two verified users with the same name may therefore share a room, and a verified
// user may join although a guest already uses that name; a guest can never take a name that a
// verified member (or a waiter) already has.
func (h *hub) stepName(jc *joinState) *joinStop {
	name, locked := h.displayName(jc)
	if name == "" {
		return failWith(protocol.CodeProtocolInvalidPayload, "/payload/displayName", "invalid display name")
	}
	if !locked && !h.cfg.AllowDuplicateNames && h.nameInUse(name, jc.cmd.Session.ID) {
		return failWith(protocol.CodeRoomNameTaken, "/payload/displayName", "display name is already in use")
	}
	jc.name, jc.nameLocked = name, locked
	return nil
}

// stepRuntimePasswd is step 10 (P2-T11): the password of a room locked at runtime. The join is
// parked as in step 5; a ticket or an admission from the lobby of an already verified join skips it.
func (h *hub) stepRuntimePasswd(jc *joinState) *joinStop { return h.accessRuntime(jc) }

// stepJoinLock is step 12 (P2-T11, access.go): the join lock (presenters, ticket holders and admitted sessions are exempt).
func (h *hub) stepJoinLock(jc *joinState) *joinStop { return h.accessJoinLock(jc) }

// stepMaxParticipant is step 13 (P2-T11, access.go): room.max_participants over the members (presenters are not exempt).
func (h *hub) stepMaxParticipant(jc *joinState) *joinStop { return h.accessFull(jc) }

// stepLobby is step 14: with the lobby on, a guest without identity, ticket or admission waits.
func (h *hub) stepLobby(jc *joinState) *joinStop {
	if !h.st.lobbyEnabled || jc.admitted || jc.ticket != nil || jc.role.PresenterLevel() || auth.HasIdentity(jc.principal) {
		return nil
	}
	if len(h.st.lobby) >= lobbyWaitersMax {
		return denyWith(protocol.DenyFull, "lobby_full") // lobby.go: the budget of room.joined and lobby.list
	}
	c := &jc.cmd
	now := h.clock.Now()
	stored := *jc
	stored.cmd.Reply = nil
	stored.cmd.Remember = nil // the admission frame is a push without ackOf: nothing to remember
	stored.cmd.Join.Password = ""
	h.st.lobby = append(h.st.lobby, lobbyWaiter{
		id: c.Session.PeerID, session: c.Session.ID, conn: c.Session.Conn,
		name: jc.name, avatar: c.Join.Avatar, authenticated: false, since: now, join: stored,
	})
	h.st.lobbyWaiting = len(h.st.lobby)
	h.publishMembers()
	h.lobbyRearm() // lobby.go: the timer of lobby.max_wait
	if c.Committed != nil {
		c.Committed(true)
	}
	h.answer(jc, "lobby.waiting", protocol.LobbyWaiting{Position: len(h.st.lobby), Since: now.UnixMilli()}, nil, h.pushLobbyList)
	return &joinStop{done: true}
}

// stepTimeLimitStart is step 15 (P2-T17): a presenter with durationSec starts the room time limit.
func (h *hub) stepTimeLimitStart(jc *joinState) *joinStop { return h.timeLimitDecide(jc) }

// ---- commit (step 16) ----

// commitJoin builds the whole answer first (a failure leaves no trace), then commits the membership,
// answers the joiner and pushes room.peer.joined to the others. The pushes are queued before the
// response reaches the signaling layer, which completes the request after them (02 section 3.6 rule 6).
func (h *hub) commitJoin(jc *joinState) {
	h.supersedeDuplicates(jc) // grace.go: room.single_session_per_identity
	c := &jc.cmd
	now := h.clock.Now()
	p := peer{
		id: c.Session.PeerID, session: c.Session.ID, conn: c.Session.Conn, joinedAt: now,
		name: jc.name, avatar: c.Join.Avatar, role: jc.role, media: c.Join.Media, client: c.Join.Client,
		connection: protocol.ConnOnline, authenticated: auth.HasIdentity(jc.principal), nameLocked: jc.nameLocked,
		clientUUID: c.Session.ClientUUID, principal: jc.principal, ip: c.Session.Conn.RemoteIP(),
	}
	if c.Join.Notify != nil {
		v := *c.Join.Notify
		p.notify = &v
	}
	hostID := h.st.hostID
	if jc.becameHost {
		hostID = p.id
	}
	joined, err := h.buildJoined(&p, hostID, now, false)
	if err != nil {
		h.log.Error("join_snapshot", "err", err)
		sendErr(c.Reply, errInternal)
		return
	}
	frame, err := h.encodeJoined(c.JoinID, joined)
	if err != nil {
		h.log.Error("join_snapshot_encode", "err", err)
		sendErr(c.Reply, errInternal)
		return
	}
	pushJoined, err := h.encode("room.peer.joined", protocol.RoomPeerJoined{Peer: h.peerInfo(&p)})
	if err != nil {
		h.log.Error("join_push_encode", "err", err)
		sendErr(c.Reply, errInternal)
		return
	}
	var pushHost []byte
	if jc.becameHost && len(h.st.peers) > 0 {
		id := string(p.id)
		if pushHost, err = h.encode("room.updated", protocol.RoomUpdated{HostID: &id}); err != nil {
			h.log.Error("join_push_encode", "err", err)
			sendErr(c.Reply, errInternal)
			return
		}
	}
	// Nothing below can fail: the membership is committed.
	h.addPeer(p)
	if jc.becameHost {
		h.st.hostID = p.id
		h.publishMembers()
	}
	if c.Committed != nil {
		c.Committed(false)
	}
	if c.Remember != nil {
		c.Remember(frame)
	}
	h.sendFrame(c.Session.Conn, OutboundFrame{Bytes: frame})
	h.wbAutoSnapshot(h.st.peers[p.id]) // the parts of a non-empty board follow the room.joined
	h.broadcast(OutboundFrame{Bytes: pushJoined}, p.id)
	if pushHost != nil {
		h.broadcast(OutboundFrame{Bytes: pushHost}, p.id)
	}
	h.timeLimitAfterCommit(p.id) // P2-T17: a limit started by this join is announced after the room.joined and the peer.joined
	h.boAfterCommit(p.id)        // P2-T19: breakout.state of the others, the saved main-room state is spent
	send(c.Reply, Reply[JoinResult]{Value: JoinResult{Type: "room.joined", Frame: frame, Peer: p.id}})
}

// ---- the snapshot ----

// peerInfo is the public description of a member. It has no field for the client uuid, the
// address, the identity or a password, and the client description is omitted when
// room.expose_client_info is off.
func (h *hub) peerInfo(p *peer) protocol.PeerInfo {
	pi := protocol.PeerInfo{
		PeerID: string(p.id), DisplayName: p.name, Avatar: p.avatar, Role: p.role, Media: p.media,
		JoinedAt: p.joinedAt.UnixMilli(), Connection: p.connState(),
		Authenticated: p.authenticated, NameVerified: p.nameLocked,
	}
	if !h.cfg.HideClientInfo && p.client != (protocol.PeerClient{}) {
		c := p.client
		pi.Client = &c
	}
	return pi
}

// sortedPeers lists the members by join time, ties by id.
func (h *hub) sortedPeers() []*peer {
	out := make([]*peer, 0, len(h.st.peers))
	for _, p := range h.st.peers {
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].joinedAt.Equal(out[j].joinedAt) {
			return out[i].joinedAt.Before(out[j].joinedAt)
		}
		return out[i].id < out[j].id
	})
	return out
}

// buildJoined assembles the complete snapshot of 02 section 5.3.2 for p, who is either about to be
// committed (hostID is then the host after the commit) or already a member (rebuild, resume).
// Parts that belong to later tasks are empty but never null: a client indexes into them.
func (h *hub) buildJoined(p *peer, hostID PeerID, now time.Time, resumed bool) (protocol.RoomJoined, error) {
	peers := make([]protocol.PeerInfo, 0, len(h.st.peers))
	for _, o := range h.sortedPeers() {
		if o.id != p.id {
			peers = append(peers, h.peerInfo(o))
		}
	}
	grant, err := h.apiGrant(p)
	if err != nil {
		return protocol.RoomJoined{}, err
	}
	main := string(h.id)
	if m, ok := protocol.MainRoomOf(main); ok {
		main = m
	}
	j := protocol.RoomJoined{
		RoomID: string(h.id), MainRoomID: main, Resumed: resumed,
		Self: h.peerInfo(p), Peers: peers,
		Room: protocol.RoomState{
			LobbyEnabled: h.st.lobbyEnabled, MaxParticipants: h.opts.Limits.MaxParticipants,
			HostID: string(hostID), CreatedAt: h.st.createdAt.UnixMilli(),
			Locked: h.isLocked(), JoinLocked: h.isJoinLocked(),
			TimeLimit: h.timeLimitView(now),
		},
		ICE:         h.iceConfig(p.id, now),
		Polls:       h.pollViews(p),
		Wb:          h.wbMeta(),
		Annotations: h.annotationsState(),
		AIPolicy:    h.aiPolicy(),
		APIToken:    grant,
		Player:      h.playerView(),   // player.go (P2-T22)
		Captions:    h.captionsView(), // captions.go (P2-T22)
		Breakout:    h.boView(p),      // breakout.go (P2-T19): the state of the session as this member sees it
	}
	j.RecordingNotice = h.modRecordingNotice() // moderation.go (P2-T15): at most ~1.2 KiB
	if p.role.PresenterLevel() {
		j.Lobby = h.lobbyEntries()
	}
	return j, nil
}

// encodeJoined encodes the snapshot (ackOf "" for a push). The members' avatars are what can make
// it large (up to 48 KiB each): when the frame would exceed the outbound cap the avatars of the
// other peers and of the waiters are left out (they are decoration, and a peer can still be
// told its own), then the lists of the breakout manager view, then the annotations (annFallback), and only when
// that is not enough is the snapshot refused. A frame over the cap is never sent.
func (h *hub) encodeJoined(ackOf string, j protocol.RoomJoined) ([]byte, error) {
	b, err := h.encodeAck("room.joined", ackOf, j)
	if err != nil || len(b) <= protocol.OutboundEnvelopeMaxBytes {
		return b, err
	}
	h.log.Warn("join_snapshot_too_large", "bytes", len(b), "peers", len(j.Peers))
	j.Peers = append([]protocol.PeerInfo(nil), j.Peers...)
	for i := range j.Peers {
		j.Peers[i].Avatar = ""
	}
	j.Lobby = append([]protocol.LobbyEntry(nil), j.Lobby...)
	for i := range j.Lobby {
		j.Lobby[i].Avatar = ""
	}
	if b, err = h.encodeAck("room.joined", ackOf, j); err != nil {
		return nil, err
	}
	if len(b) > protocol.OutboundEnvelopeMaxBytes && j.Breakout != nil && (len(j.Breakout.Rooms) > 0 || len(j.Breakout.MainMembers) > 0) {
		// the lists of the manager view of a breakout session: the manager asks for them with breakout.state (it is a snapshot
		// of what the pushes keep up to date, the family is capped by max_participants: this is a net, not a stage that is expected)
		bo := *j.Breakout
		bo.Rooms, bo.MainMembers = nil, nil
		j.Breakout = &bo
		if b, err = h.encodeAck("room.joined", ackOf, j); err != nil {
			return nil, err
		}
	}
	if len(b) > protocol.OutboundEnvelopeMaxBytes { // third stage: never fail a join because of the annotations
		if b, err = h.annFallback(ackOf, j, b); err != nil {
			return nil, err
		}
	}
	if len(b) > protocol.OutboundEnvelopeMaxBytes {
		return nil, fmt.Errorf("room.joined is %d bytes without avatars: over the %d byte cap", len(b), protocol.OutboundEnvelopeMaxBytes)
	}
	return b, nil
}

// iceConfig is the ICE configuration of a peer with fresh ephemeral TURN credentials (pure CPU).
func (h *hub) iceConfig(id PeerID, now time.Time) protocol.ICEConfig {
	cfg := protocol.ICEConfig{TransportPolicy: protocol.ICEPolicyAll}
	switch t := h.turn.(type) {
	case nil:
	case ICEIssuer:
		cfg = t.ICE(id, now)
	default:
		servers, exp := t.Issue(id, now)
		cfg.Servers = servers
		if !exp.IsZero() {
			cfg.ExpiresAt = exp.UnixMilli()
		}
	}
	if cfg.Servers == nil {
		cfg.Servers = []protocol.ICEServer{}
	}
	if !cfg.TransportPolicy.Valid() {
		cfg.TransportPolicy = protocol.ICEPolicyAll
	}
	return cfg
}

// apiGrant mints the room-scoped REST token of a member. The token is a secret: it goes into the
// frame for its owner and nowhere else (never into a log line or an event).
func (h *hub) apiGrant(p *peer) (protocol.APITokenGrant, error) {
	if h.tokens == nil {
		return protocol.APITokenGrant{}, nil
	}
	tok, claims, err := h.tokens.IssueAPIToken(auth.APIClaims{
		PeerID: string(p.id), SessionID: string(p.session), Room: string(h.id), Role: p.role,
	})
	if err != nil {
		return protocol.APITokenGrant{}, fmt.Errorf("issue api token: %w", err)
	}
	return protocol.APITokenGrant{APIToken: tok, ExpiresAt: claims.ExpiresAt.UnixMilli()}, nil
}

// aiPolicy is the AI policy of room.joined: a copy, with empty lists instead of nulls.
func (h *hub) aiPolicy() protocol.AIPolicy {
	var pol protocol.AIPolicy
	if h.aiPol != nil {
		pol = h.aiPol()
	}
	provs := make([]protocol.AIPolicyProvider, len(pol.BroadcastProviders))
	for i, p := range pol.BroadcastProviders {
		p.Models = append([]string{}, p.Models...)
		provs[i] = p
	}
	pol.BroadcastProviders = provs
	return pol
}

// lobbyEntries is the lobby as presenters see it: no uuid, no identity.
func (h *hub) lobbyEntries() []protocol.LobbyEntry {
	if len(h.st.lobby) == 0 {
		return nil
	}
	out := make([]protocol.LobbyEntry, len(h.st.lobby))
	for i := range h.st.lobby {
		w := &h.st.lobby[i]
		out[i] = protocol.LobbyEntry{
			PeerID: string(w.id), DisplayName: w.name, Avatar: w.avatar,
			WaitingSince: w.since.UnixMilli(), Authenticated: w.authenticated,
		}
	}
	return out
}

// pushLobbyList sends lobby.list to every presenter-level member (a change of the lobby).
func (h *hub) pushLobbyList() {
	entries := h.lobbyEntries()
	if entries == nil {
		entries = []protocol.LobbyEntry{}
	}
	b, err := h.encode("lobby.list", protocol.LobbyList{Entries: entries})
	if err == nil && len(b) > protocol.OutboundEnvelopeMaxBytes { // avatars again: the names alone cannot reach the cap
		for i := range entries {
			entries[i].Avatar = ""
		}
		b, err = h.encode("lobby.list", protocol.LobbyList{Entries: entries})
	}
	if err != nil {
		h.log.Error("lobby_list_encode", "err", err)
		return
	}
	for _, p := range h.sortedPeers() {
		if p.role.PresenterLevel() {
			h.sendTo(p, OutboundFrame{Bytes: b})
		}
	}
}

// ---- rebuild ----

// reannounceAll is the first act of a rebuilt hub (02 section 3.7): every member gets a fresh
// room.joined (a push, no ackOf) and every waiter lobby.waiting, so that clients converge on the
// restored state.
func (h *hub) reannounceAll() {
	// First of all: the hold of a restored breakout hub ends here, whatever happens below (a panic in the snapshot of one member
	// must not leave the family without its parent for good).
	h.boResync() // breakout.go (P2-T19): the family is told the state of this hub again
	now := h.clock.Now()
	for _, p := range h.sortedPeers() {
		j, err := h.buildJoined(p, h.st.hostID, now, false)
		if err != nil {
			h.log.Error("reannounce_snapshot", "err", err)
			continue
		}
		b, err := h.encodeJoined("", j)
		if err != nil {
			h.log.Error("reannounce_encode", "err", err)
			continue
		}
		h.sendTo(p, OutboundFrame{Bytes: b})
		h.wbAutoSnapshot(p)
	}
	for i := range h.st.lobby {
		w := &h.st.lobby[i]
		b, err := h.encode("lobby.waiting", protocol.LobbyWaiting{Position: i + 1, Since: w.since.UnixMilli()})
		if err != nil {
			h.log.Error("reannounce_encode", "err", err)
			continue
		}
		h.sendFrame(w.conn, OutboundFrame{Bytes: b})
	}
	h.lobbyRearm() // lobby.go: the waiters are back, so is the timer of lobby.max_wait
}

// ---- leave ----

// leave is the LeaveCmd handler.
func (h *hub) leave(c LeaveCmd) {
	reason := c.Reason
	if !reason.Valid() {
		reason = protocol.LeaveLeft
	}
	if p := h.memberOf(c.Session); p != nil {
		h.dropMember(p.id, reason)
		send(c.Reply, Reply[struct{}]{})
		return
	}
	if i := h.waiterIndex(c.Session); i >= 0 {
		h.st.lobby = append(h.st.lobby[:i], h.st.lobby[i+1:]...)
		h.st.lobbyWaiting = len(h.st.lobby)
		h.publishMembers()
		h.lobbyRearm() // lobby.go
		h.pushLobbyList()
		send(c.Reply, Reply[struct{}]{})
		return
	}
	sendErr(c.Reply, &protocol.ErrorBody{Code: protocol.CodeRoomNotJoined, Message: "not a member of this room"})
}

// dropMember ends a membership and tells the others (room.peer.left{reason}). It is the one path
// for every way a member goes away without the room closing: leave, move, and later the grace
// expiry, kick and ban. The PeerLeft event fires exactly once per membership (removePeer).
func (h *hub) dropMember(id PeerID, reason protocol.LeaveReason) {
	p, ok := h.st.peers[id]
	if !ok {
		return
	}
	gone := *p
	wasHost := id == h.st.hostID
	h.removePeer(id, reason)
	if wasHost {
		h.st.hostID = ""
		h.publishMembers()
	}
	if b, err := h.encode("room.peer.left", protocol.RoomPeerLeft{PeerID: string(id), Reason: reason}); err != nil {
		h.log.Error("peer_left_encode", "err", err)
	} else {
		h.broadcast(OutboundFrame{Bytes: b}, "")
	}
	h.afterMemberLeft(&gone, wasHost, reason)
}

// afterMemberLeft is the hook for what follows a departure: host re-election (P2-T12), the
// breakout managers' state (P2-T19), annotation cleanup (P2-T21). gone is a copy.
func (h *hub) afterMemberLeft(gone *peer, wasHost bool, reason protocol.LeaveReason) {
	h.reelectAfter(gone, wasHost, reason) // roles.go (P2-T12)
	h.modAfterLeft(gone)                  // moderation.go (P2-T15): the recording notice ends with who set it
	h.annAfterLeft(gone)                  // annotate.go (P2-T21)
	h.relaysMemberLeft(gone, reason)      // captions.go, files.go, geo.go (P2-T22)
	h.boAfterLeft(gone, reason)           // breakout.go (P2-T19): the saved main-room state, breakout.state
}

// ---- lookups and helpers ----

func (h *hub) memberOf(sid SessionID) *peer {
	for _, p := range h.st.peers {
		if p.session == sid {
			return p
		}
	}
	return nil
}

func (h *hub) waiterIndex(sid SessionID) int {
	for i := range h.st.lobby {
		if h.st.lobby[i].session == sid {
			return i
		}
	}
	return -1
}

// isFresh reports whether a join now would create the room: no member, no waiter, no live breakout
// child and no state saved from an earlier period, and not a breakout sub-room (created by its
// parent, so never new). It is computed here, in the command, from the state the join is applied
// to: an empty hub that the reaper has not closed yet counts as new, and a creator that lost the
// race for the hub does not.
func (h *hub) isFresh() bool {
	return h.opts.Parent == nil && len(h.st.peers) == 0 && len(h.st.lobby) == 0 &&
		h.st.liveChildren == 0 && !h.st.hasSaved && !h.timeLimitIsReached()
}

// displayName is the name a joiner gets and whether it is locked: the verified name of an identity
// that pins it (OIDC lock_name, host users) wins over the requested one.
func (h *hub) displayName(jc *joinState) (string, bool) {
	pl := jc.principal
	if auth.HasIdentity(pl) && (pl.LockName || pl.Source == auth.SourceHostUser) {
		if n := cleanName(pl.Name); n != "" {
			return n, true
		}
	}
	return cleanName(jc.cmd.Join.DisplayName), false
}

// cleanName applies the shared text pipeline (NFC, no controls) to a display name; a name that is
// too long is cut to the limit first (a verified name comes from a provider we do not control).
// It returns "" when nothing usable is left.
func cleanName(s string) string {
	n, err := protocol.NormalizeText(s, protocol.TextOpts{Min: 1, Max: protocol.TextMaxLen})
	if err != nil {
		return ""
	}
	if r := []rune(n); len(r) > protocol.DisplayNameMaxLen {
		n, err = protocol.NormalizeText(string(r[:protocol.DisplayNameMaxLen]), protocol.TextOpts{Min: 1, Max: protocol.DisplayNameMaxLen})
		if err != nil {
			return ""
		}
	}
	return n
}

// nameInUse reports whether name is the name of a member or a waiter other than session self
// (NFC, case-insensitive).
func (h *hub) nameInUse(name string, self SessionID) bool {
	key := nameKey(name)
	for _, p := range h.st.peers {
		if p.session != self && nameKey(p.name) == key {
			return true
		}
	}
	for i := range h.st.lobby {
		if w := &h.st.lobby[i]; w.session != self && nameKey(w.name) == key {
			return true
		}
	}
	return false
}

// nameKey is the comparison key of a display name: every rune is mapped to the smallest member
// of its Unicode simple case-folding orbit (names are NFC already, see cleanName).
func nameKey(s string) string {
	b := make([]rune, 0, len(s))
	for _, r := range s {
		lowest := r
		for f := unicode.SimpleFold(r); f != r; f = unicode.SimpleFold(f) {
			if f < lowest {
				lowest = f
			}
		}
		b = append(b, lowest)
	}
	return string(b)
}

// encodeAck builds a server frame that answers the request ackOf: a fresh id, the room, the
// server clock.
func (h *hub) encodeAck(typ protocol.MessageType, ackOf string, payload any) ([]byte, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("encode %s payload: %w", typ, err)
	}
	b, err := json.Marshal(protocol.Envelope{
		ID: h.newID(), Type: typ, RoomID: string(h.id), Payload: raw,
		Timestamp: h.clock.Now().UnixMilli(), AckOf: ackOf,
	})
	if err != nil {
		return nil, fmt.Errorf("encode %s envelope: %w", typ, err)
	}
	return b, nil
}
