package room

import (
	"crypto/sha256"
	"errors"
	"log/slog"
	"sort"
	"time"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Polls (P2-T18, 02 section 5.15). The hub is the authority: it validates the poll, tallies the votes and
// answers each member with ITS OWN view of the poll (isMine, myVote). Everything here runs on the hub goroutine;
// the state lives in roomState.polls and nothing of it leaves the hub (a view is a copy, a frame is bytes).
//
// The voter key. A vote belongs to (clientUuid, displayName AT JOIN), not to a peer or a session: it survives a
// reload or a resume, it tells apart two people who share a browser (same clientUuid, different names), and
// two sessions of the same person (two tabs) hold ONE vote between them (R5 of 01 section 3.10: one vote per
// voter per poll, -1 retracts). The key is a hash of the two parts, pinned when the member joins (buildJoined
// of a peer that is not a member yet is the join: see pollViews) so that peer.rename never changes it. It is
// never sent to a client and never logged: it has no String that shows it, and the poll frames carry only
// the public names. The creator of a poll is a voter key too: a creator who reloads still manages the poll.
//
// Fan-out. A poll update is a view per recipient, but only two things differ between recipients (isMine and
// myVote), so the hub encodes ONE frame per distinct (isMine, myVote) pair and sends the same bytes to every
// recipient of that class: at most options+2 encodings per update whatever the number of members (a room of
// 50 costs a handful of marshals, not 50). The views are built from a cached per-poll base that a vote or a
// close invalidates.
//
// Live updates are throttled (parity: MiroTalk's 100 ms gap between poll events). A create, a close and a
// delete are pushed at once; a vote is pushed to everybody at once when the poll has been quiet for 100 ms
// (leading edge), and otherwise only to the voter (its own request must see its own result before the ack) while the
// poll is marked pending; ONE hub timer (timerPollFlush, on the injected Clock) pushes the final tally to
// everybody at the end of the window (trailing edge), so a burst of votes costs two fan-outs. The request
// rate itself (poll bucket, 10/s burst 3) is the router's, not the hub's.
//
// Lifetime. The polls live as long as the hub: an empty room survives idle_ttl with its polls (a reload does not
// lose them, 01 section 6), and a main room whose members all moved to a breakout session stays alive while its
// children do (liveChildren) and so keeps its polls for the 10 minute return window (02 section 5.15).
// They are NOT a reason to set roomState.hasSaved: that flag makes an empty room "not new" for the join
// pipeline (first joiner presenter), and a host who reloads an otherwise empty room must still be treated as
// the first joiner. The breakout task (P2-T19) keeps the main hub alive and sets hasSaved for the
// return window itself; the polls need nothing from it. They survive a rebuild of the hub too (roomSeed.polls).

// pollThrottle is the minimum gap between two live pushes of the same poll to everybody.
const pollThrottle = 100 * time.Millisecond

// timerPollFlush (declared with the other timer kinds in hub.go) is the logical timer that ends a throttle window.

// Size bounds (a gap of 02 section 5.15, which limits polls per room but not the voters of a poll). A vote stays after its
// voter left (it must survive a reload), and the voter key is chosen by the client (client uuid and name at join),
// so without a bound a member could add a new voter to every poll by joining under a new name again and again,
// until room.joined, poll.list and poll.update outgrow protocol.OutboundEnvelopeMaxBytes (1 MiB). The bound is the
// number of DISTINCT VOTERS of one poll, pollVotersMax; a voter that has voted can always change or retract the
// vote, and a retracted vote frees its place. A new voter over the bound is refused with poll.limit_reached (the
// "quota reached" code of the registry, used here for the quota of voters: the registry has no code of its own).
//
// The count, for the worst case of the JSON that the hub encodes (json.Marshal escapes <, > and & as six bytes, and
// U+2028 as six bytes for three: six bytes per input byte is the upper bound; control characters are removed by
// the text pipeline):
//
//	one poll without voters: question 300 x 6 = 1800; creatorName 60 x 6 = 360; 10 options x (120 x 6 + 48 of
//	keys, quotes and counts) = 7680; the rest of the object about 260 -> 10100, taken as pollFixedBytes = 10240
//	one voter name: 60 x 6 + 3 (quotes, comma) = 363 = pollVoterBytes
//	pollVotersMax = 64 voters: 64 x 363 = 23232
//	20 polls, each full: 20 x (10240 + 23232) = 669440 bytes (654 KiB)
//
// That is under pollViewsBudget = 768 KiB (3/4 of the cap), which leaves 256 KiB of the 1 MiB for the rest of
// room.joined (members without avatars, ice, annotations; encodeJoined drops the avatars of the others by itself).
// poll.list carries the polls only, and one poll.update a single poll (33 KiB). The compile-time assertion below
// keeps the three numbers consistent. As a safety net, pollViews drops the voter names of the views that exceed the
// budget (the way encodeJoined drops avatars), and pollPush does the same for a frame that would exceed the cap:
// no frame of the polls over the cap is ever queued.
const (
	pollVotersMax   = 64
	pollFixedBytes  = 10240
	pollVoterBytes  = 363
	pollViewsBudget = 3 * protocol.OutboundEnvelopeMaxBytes / 4
)

// The worst case of a room full of polls must fit the budget (a negative constant does not compile).
const _ = uint(pollViewsBudget - protocol.PollsPerRoomMax*(pollFixedBytes+pollVotersMax*pollVoterBytes))

// voterKey identifies a voter (see above). It is comparable and cheap to copy.
type voterKey [sha256.Size]byte

// newVoterKey derives the key of p from its client uuid and its CURRENT name; callers pin it at join. A peer
// without a client uuid (a synthetic member of a test) is keyed by its peer id, so that two of them do not collapse.
func newVoterKey(p *peer) voterKey {
	id := p.clientUUID
	if id == "" {
		id = "peer:" + string(p.id)
	}
	a, b := sha256.Sum256([]byte(id)), sha256.Sum256([]byte(p.name))
	buf := append([]byte("aedes/poll-voter/v1"), a[:]...)
	return sha256.Sum256(append(buf, b[:]...))
}

// String, GoString and LogValue keep the key out of any rendering.
func (voterKey) String() string { return "voterKey" }

// GoString implements fmt.GoStringer.
func (voterKey) GoString() string { return "room.voterKey" }

// LogValue implements slog.LogValuer.
func (voterKey) LogValue() slog.Value { return slog.StringValue("voterKey") }

// pollVote is one vote: the option, the name to show (the voter's name when it voted) and the order of voting.
type pollVote struct {
	option int
	name   string
	seq    uint64
}

// pollData is one poll. Immutable fields are set at creation; votes, closed and the caches change on the hub goroutine only.
type pollData struct {
	id          string
	question    string
	options     []string // never modified after creation: the views share it
	anonymous   bool
	createdAt   int64 // unix ms
	creatorName string
	creator     voterKey

	closed  bool
	votes   map[voterKey]pollVote
	nextSeq uint64

	// base is the view without the per-recipient fields; snap is the immutable copy that the rebuild seed
	// holds. A change of the poll drops both.
	base *protocol.PollView
	snap *pollData
	// lastPush is the time of the last push of the poll to everybody; pending: a vote after it has not been pushed to everybody yet.
	lastPush time.Time
	pending  bool
}

// clone is a deep copy of the poll without caches and throttle state.
func (pd *pollData) clone() *pollData {
	c := &pollData{
		id: pd.id, question: pd.question, options: pd.options, anonymous: pd.anonymous, createdAt: pd.createdAt,
		creatorName: pd.creatorName, creator: pd.creator, closed: pd.closed, nextSeq: pd.nextSeq,
		votes: make(map[voterKey]pollVote, len(pd.votes)),
	}
	for k, v := range pd.votes {
		c.votes[k] = v
	}
	return c
}

// changed drops what was derived from the votes or the state.
func (pd *pollData) changed() { pd.base, pd.snap = nil, nil }

// setVote records the vote of k (option -1 retracts it) and reports whether anything changed.
func (pd *pollData) setVote(k voterKey, option int, name string) bool {
	cur, has := pd.votes[k]
	switch {
	case option < 0:
		if !has {
			return false
		}
		delete(pd.votes, k)
	case has && cur.option == option:
		return false
	default:
		pd.nextSeq++
		pd.votes[k] = pollVote{option: option, name: name, seq: pd.nextSeq}
	}
	pd.changed()
	return true
}

// baseView is the poll as every recipient sees it: the tally, the voters (named, in the order they voted, unless
// the poll is anonymous). IsMine and MyVote are the recipient's and are set on a copy. The result is cached
// and shared read-only.
func (pd *pollData) baseView() *protocol.PollView {
	if pd.base != nil {
		return pd.base
	}
	opts := make([]protocol.PollOptionView, len(pd.options))
	for i, t := range pd.options {
		opts[i].Text = t
	}
	ordered := make([]pollVote, 0, len(pd.votes))
	for _, v := range pd.votes {
		ordered = append(ordered, v)
	}
	sort.Slice(ordered, func(i, j int) bool { return ordered[i].seq < ordered[j].seq })
	for _, v := range ordered {
		opts[v.option].Votes++
		if !pd.anonymous {
			opts[v.option].Voters = append(opts[v.option].Voters, v.name)
		}
	}
	pd.base = &protocol.PollView{
		ID: pd.id, Question: pd.question, Anonymous: pd.anonymous, Open: !pd.closed, CreatedAt: pd.createdAt,
		CreatorName: pd.creatorName, MyVote: -1, TotalVotes: len(ordered), Options: opts,
	}
	return pd.base
}

// viewFor is the poll as the voter k sees it.
func (pd *pollData) viewFor(k voterKey) protocol.PollView {
	v := *pd.baseView()
	v.IsMine = k == pd.creator
	if vote, ok := pd.votes[k]; ok {
		v.MyVote = vote.option
	}
	return v
}

// pollState is the polls of one room (roomState.polls).
type pollState struct {
	list []*pollData // creation order
	byID map[string]*pollData
	// pins maps a member to its voter key, fixed when it joined; pinsSnap is the immutable copy for the seed.
	pins     map[PeerID]voterKey
	pinsSnap map[PeerID]voterKey
	// encodes counts the update frames encoded (tests prove that the cost does not grow with the recipients).
	encodes int
	// votersMax, viewsBudget and frameMax are the bounds above; the fields exist so that tests can lower them.
	votersMax, viewsBudget, frameMax int
}

// pollsSeed is what a rebuilt hub starts from: immutable snapshots of the polls and the pinned keys. It is
// shared between the old hub and its successor, which clones the polls before it changes them.
type pollsSeed struct {
	polls []*pollData
	pins  map[PeerID]voterKey
}

// seed returns the immutable copy of the state for roomSeed (nil when there is nothing to keep). It reuses the
// snapshot of every poll that did not change, so a vote costs a copy of one poll.
func (ps *pollState) seed() *pollsSeed {
	if ps == nil || (len(ps.list) == 0 && len(ps.pins) == 0) {
		return nil
	}
	s := &pollsSeed{polls: make([]*pollData, len(ps.list))}
	for i, pd := range ps.list {
		if pd.snap == nil {
			pd.snap = pd.clone()
		}
		s.polls[i] = pd.snap
	}
	if ps.pinsSnap == nil {
		ps.pinsSnap = make(map[PeerID]voterKey, len(ps.pins))
		for id, k := range ps.pins {
			ps.pinsSnap[id] = k
		}
	}
	s.pins = ps.pinsSnap
	return s
}

// pollsState returns the polls of the room, creating them (and registering the flush handler) on first use.
func (h *hub) pollsState() *pollState {
	if h.st.polls == nil {
		h.st.polls = &pollState{
			byID: map[string]*pollData{}, pins: map[PeerID]voterKey{},
			votersMax: pollVotersMax, viewsBudget: pollViewsBudget, frameMax: protocol.OutboundEnvelopeMaxBytes,
		}
		h.st.handlers[timerPollFlush] = h.pollFlush
	}
	return h.st.polls
}

// restorePolls loads the polls of the seed of a rebuilt hub (newHub). The snapshots are shared with the old
// hub and never changed: the poll is a clone that remembers its snapshot.
func (h *hub) restorePolls(s *pollsSeed) {
	if s == nil {
		return
	}
	ps := h.pollsState()
	for _, sp := range s.polls {
		pd := sp.clone()
		pd.snap = sp
		ps.list = append(ps.list, pd)
		ps.byID[pd.id] = pd
	}
	for id, k := range s.pins {
		ps.pins[id] = k
	}
	ps.pinsSnap = s.pins
}

// pollsChanged refreshes the rebuild seed after a change of the polls (publishMembers does it for the pins).
func (h *hub) pollsChanged() { h.st.lastGood.polls = h.st.polls.seed() }

// pollPinVoter fixes the voter key of p from its current name (the name at join) and forgets the keys of
// members that are gone.
func (h *hub) pollPinVoter(p *peer) voterKey {
	ps := h.pollsState()
	if len(ps.pins) > 2*len(h.st.peers)+16 {
		for id := range ps.pins {
			if _, member := h.st.peers[id]; !member && id != p.id {
				delete(ps.pins, id)
			}
		}
	}
	k := newVoterKey(p)
	ps.pins[p.id] = k
	ps.pinsSnap = nil
	return k
}

// pollVoterOf is the voter key of a member: the one pinned at join (a member that has none, such as a synthetic
// one, gets it from its current name now).
func (h *hub) pollVoterOf(p *peer) voterKey {
	if k, ok := h.pollsState().pins[p.id]; ok {
		return k
	}
	return h.pollPinVoter(p)
}

// pollViews is the polls as p sees them: for room.joined (never nil) and poll.list. buildJoined of a peer that
// is not a member yet IS the join, and pins its voter key from the name it joins with.
func (h *hub) pollViews(p *peer) []protocol.PollView {
	var k voterKey
	if _, member := h.st.peers[p.id]; member {
		k = h.pollVoterOf(p)
	} else {
		k = h.pollPinVoter(p)
	}
	ps := h.pollsState()
	out := make([]protocol.PollView, 0, len(ps.list))
	for _, pd := range ps.list {
		out = append(out, pd.viewFor(k))
	}
	pollFit(out, ps.viewsBudget)
	return out
}

// pollViewBytes is an upper bound of the encoded size of a view, split into what is fixed and what the voter names take.
func pollViewBytes(v *protocol.PollView) (fixed, voters int) {
	fixed = 260 + 6*(len(v.Question)+len(v.CreatorName))
	for i := range v.Options {
		fixed += 48 + 6*len(v.Options[i].Text)
		for _, n := range v.Options[i].Voters {
			voters += 6*len(n) + 3
		}
	}
	return fixed, voters
}

// pollFit is the safety net of the snapshot: when the views together could exceed budget, the voter names are left
// out of the views, starting with the last poll, until they fit (the counts stay). The views are copied before
// they change, as they share their options with the cached base. With the bound on the voters it never acts.
func pollFit(views []protocol.PollView, budget int) {
	total := 0
	names := make([]int, len(views))
	for i := range views {
		f, v := pollViewBytes(&views[i])
		total += f + v
		names[i] = v
	}
	for i := len(views) - 1; i >= 0 && total > budget; i-- {
		if names[i] == 0 {
			continue
		}
		views[i].Options = pollWithoutVoters(views[i].Options)
		total -= names[i]
	}
}

// pollWithoutVoters is a copy of the options without the voter names.
func pollWithoutVoters(opts []protocol.PollOptionView) []protocol.PollOptionView {
	out := make([]protocol.PollOptionView, len(opts))
	for i, o := range opts {
		out[i] = protocol.PollOptionView{Text: o.Text, Votes: o.Votes}
	}
	return out
}

func (h *hub) pollByID(id string) *pollData {
	if h.st.polls == nil {
		return nil
	}
	return h.st.polls.byID[id]
}

// pollRecipients are the members in peer-id order (the order of broadcast).
func (h *hub) pollRecipients() []*peer {
	out := make([]*peer, 0, len(h.st.peers))
	for _, p := range h.st.peers {
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].id < out[j].id })
	return out
}

// pollEnvelope encodes a server-originated frame (no HTML escaping: a poll text may hold "<" and the frame must not grow).
func (h *hub) pollEnvelope(id string, at int64, typ protocol.MessageType, payload any) ([]byte, error) {
	raw, err := marshalPlain(payload)
	if err != nil {
		return nil, err
	}
	return marshalPlain(protocol.Envelope{ID: id, Type: typ, RoomID: string(h.id), Payload: raw, Timestamp: at})
}

// pollClass is what distinguishes the frames of one update: whether the recipient created the poll and what it voted.
type pollClass struct {
	mine bool
	vote int
}

// pollPush sends poll.update for pd to every member, or to only if it is not nil. Each recipient gets its own
// view; the frame of a class of recipients is encoded once. Nothing blocks (sendTo).
func (h *hub) pollPush(pd *pollData, createdBy, closedBy string, only *peer) {
	ps := h.pollsState()
	id, at := h.newID(), h.clock.Now().UnixMilli()
	frames := make(map[pollClass][]byte, len(pd.options)+2)
	deliver := func(p *peer) {
		k := h.pollVoterOf(p)
		cls := pollClass{mine: k == pd.creator, vote: -1}
		if v, ok := pd.votes[k]; ok {
			cls.vote = v.option
		}
		b, seen := frames[cls]
		if !seen {
			view := *pd.baseView()
			view.IsMine, view.MyVote = cls.mine, cls.vote
			var err error
			b, err = h.pollEnvelope(id, at, "poll.update", protocol.PollUpdate{Poll: view, CreatedBy: createdBy, ClosedBy: closedBy})
			ps.encodes++
			if err == nil && len(b) > ps.frameMax { // safety net: never queue a frame over the cap; leave the names out
				view.Options = pollWithoutVoters(view.Options)
				b, err = h.pollEnvelope(id, at, "poll.update", protocol.PollUpdate{Poll: view, CreatedBy: createdBy, ClosedBy: closedBy})
				ps.encodes++
				if err == nil && len(b) > ps.frameMax {
					err = errPollFrameTooLarge
				}
			}
			if err != nil {
				h.log.Error("poll_encode", "err", err)
				b = nil
			}
			frames[cls] = b
		}
		if b != nil {
			h.sendTo(p, OutboundFrame{Bytes: b})
		}
	}
	if only != nil {
		deliver(only)
		return
	}
	for _, p := range h.pollRecipients() {
		deliver(p)
	}
}

// pollArmFlush arms the flush timer for the earliest end of a throttle window among the pending polls, or stops it.
func (h *hub) pollArmFlush() {
	var due time.Time
	found := false
	for _, pd := range h.pollsState().list {
		if t := pd.lastPush.Add(pollThrottle); pd.pending && (!found || t.Before(due)) {
			due, found = t, true
		}
	}
	if !found {
		h.cancelTimer(timerPollFlush)
		return
	}
	h.schedule(timerPollFlush, max(due.Sub(h.clock.Now()), 0))
}

// pollFlush is the timer handler: it pushes the final tally of every poll whose window has ended.
func (h *hub) pollFlush() {
	now := h.clock.Now()
	for _, pd := range h.pollsState().list {
		if pd.pending && !now.Before(pd.lastPush.Add(pollThrottle)) {
			pd.pending, pd.lastPush = false, now
			h.pollPush(pd, "", "", nil)
		}
	}
	h.pollArmFlush()
}

// pollVoterName is the name shown next to a vote (the protocol caps it at 60 code points).
func pollVoterName(s string) string {
	if utf8.RuneCountInString(s) <= protocol.PollVoterNameMaxLen {
		return s
	}
	return string([]rune(s)[:protocol.PollVoterNameMaxLen])
}

var (
	errPollNotFound = &protocol.ErrorBody{Code: protocol.CodePollNotFound, Message: "no such poll", Field: "/payload/pollId"}
	errPollClosed   = &protocol.ErrorBody{Code: protocol.CodePollClosed, Message: "the poll is closed", Field: "/payload/pollId"}
	errPollLimit    = &protocol.ErrorBody{Code: protocol.CodePollLimitReached, Message: "too many polls in this room"}
	errPollOption   = &protocol.ErrorBody{Code: protocol.CodePollInvalidOption, Message: "option out of range", Field: "/payload/option"}
	errPollVoters   = &protocol.ErrorBody{Code: protocol.CodePollLimitReached, Message: "too many voters in this poll", Field: "/payload/pollId"}
	// errPollOptions is room.polls.options_max of the operator (the protocol maximum is the router's check).
	errPollOptions = &protocol.ErrorBody{Code: protocol.CodeProtocolInvalidPayload, Message: "too many options for this server", Field: "/payload/options"}

	errPollFrameTooLarge = errors.New("poll frame over the outbound cap")
)

// Every poll command is a member command that the hub can answer when it panics or terminates.
var (
	_ executor = PollCreateCmd{}
	_ executor = PollVoteCmd{}
	_ executor = PollCloseCmd{}
	_ executor = PollDeleteCmd{}
	_ executor = PollListCmd{}
)

// PollCreateCmd is poll.create: the payload is the one the router decoded; the hub normalises it again with the
// same rules (a command built by anything else cannot break the limits), enforces the quota of polls per room,
// and answers {pollId} after poll.update{poll, createdBy} reached every member, the sender included.
type PollCreateCmd struct {
	MemberCmd
	Question  string
	Options   []string
	Anonymous bool
}

func (c PollCreateCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	req := protocol.PollCreate{Question: c.Question, Options: append([]string(nil), c.Options...), Anonymous: c.Anonymous}
	if err := req.Validate(protocol.NewValidator()); err != nil {
		body := protocol.BodyOf(err)
		h.refuse(&c.MemberCmd, &body)
		return
	}
	if len(req.Options) > quota(h.cfg.PollOptionsMax, protocol.PollOptionsMax) { // room.polls.options_max
		h.refuse(&c.MemberCmd, errPollOptions)
		return
	}
	ps := h.pollsState()
	if len(ps.list) >= quota(h.cfg.PollsMax, protocol.PollsPerRoomMax) { // room.polls.max
		h.refuse(&c.MemberCmd, errPollLimit)
		return
	}
	now := h.clock.Now()
	pd := &pollData{
		id: h.newID(), question: req.Question, options: req.Options, anonymous: req.Anonymous, createdAt: now.UnixMilli(),
		creatorName: pollVoterName(from.name), creator: h.pollVoterOf(from),
		votes: map[voterKey]pollVote{}, lastPush: now,
	}
	ps.list = append(ps.list, pd)
	ps.byID[pd.id] = pd
	h.pollsChanged()
	h.respond(&c.MemberCmd, from, protocol.PollCreateResult{PollID: pd.id}, func() { h.pollPush(pd, string(from.id), "", nil) })
}

// PollVoteCmd is poll.vote: Option is the index of the option, -1 retracts the vote. A member has ONE vote per poll
// (its voter key does); a new option replaces the old one. Errors: poll.not_found, poll.closed, poll.invalid_option.
// A vote that changes nothing is a success that pushes nothing but the sender's own view.
type PollVoteCmd struct {
	MemberCmd
	PollID string
	Option int
}

func (c PollVoteCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	pd := h.pollByID(c.PollID)
	switch {
	case pd == nil:
		h.refuse(&c.MemberCmd, errPollNotFound)
		return
	case pd.closed:
		h.refuse(&c.MemberCmd, errPollClosed)
		return
	case c.Option < protocol.PollRetractVote || c.Option >= len(pd.options):
		h.refuse(&c.MemberCmd, errPollOption)
		return
	}
	key := h.pollVoterOf(from)
	if _, voted := pd.votes[key]; !voted && c.Option >= 0 && len(pd.votes) >= h.pollsState().votersMax {
		h.refuse(&c.MemberCmd, errPollVoters) // a new voter over the bound; whoever voted can always change or retract
		return
	}
	if !pd.setVote(key, c.Option, pollVoterName(from.name)) {
		h.respond(&c.MemberCmd, from, nil, func() { h.pollPush(pd, "", "", from) })
		return
	}
	h.pollsChanged()
	now := h.clock.Now()
	if !pd.pending && !now.Before(pd.lastPush.Add(pollThrottle)) {
		pd.lastPush = now
		h.respond(&c.MemberCmd, from, nil, func() { h.pollPush(pd, "", "", nil) })
		return
	}
	pd.pending = true // inside the window: the voter sees its vote now, the others at the end of the window
	h.pollArmFlush()
	h.respond(&c.MemberCmd, from, nil, func() { h.pollPush(pd, "", "", from) })
}

// pollManage finds the poll and checks that from may close or delete it: the creator (by voter key) or a presenter-level
// member, by the role in the hub's table. On failure it has answered and returns nil.
func (h *hub) pollManage(c *MemberCmd, from *peer, id string) *pollData {
	pd := h.pollByID(id)
	if pd == nil {
		h.refuse(c, errPollNotFound)
		return nil
	}
	if !from.role.PresenterLevel() && h.pollVoterOf(from) != pd.creator {
		h.refuse(c, errForbidden)
		return nil
	}
	return pd
}

// PollCloseCmd is poll.close: the creator or a presenter closes the poll; poll.update{poll, closedBy} reaches every member at
// once. Closing a closed poll is poll.closed.
type PollCloseCmd struct {
	MemberCmd
	PollID string
}

func (c PollCloseCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	pd := h.pollManage(&c.MemberCmd, from, c.PollID)
	if pd == nil {
		return
	}
	if pd.closed {
		h.refuse(&c.MemberCmd, errPollClosed)
		return
	}
	pd.closed, pd.pending, pd.lastPush = true, false, h.clock.Now()
	pd.changed()
	h.pollsChanged()
	h.pollArmFlush()
	h.respond(&c.MemberCmd, from, nil, func() { h.pollPush(pd, "", string(from.id), nil) })
}

// PollDeleteCmd is poll.delete: the creator or a presenter removes the poll, open or closed; poll.deleted reaches every
// member, the sender included.
type PollDeleteCmd struct {
	MemberCmd
	PollID string
}

func (c PollDeleteCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	pd := h.pollManage(&c.MemberCmd, from, c.PollID)
	if pd == nil {
		return
	}
	ps := h.pollsState()
	delete(ps.byID, pd.id)
	for i, x := range ps.list {
		if x == pd {
			ps.list = append(ps.list[:i], ps.list[i+1:]...)
			break
		}
	}
	h.pollsChanged()
	h.pollArmFlush()
	h.respond(&c.MemberCmd, from, nil, func() {
		b, err := h.pollEnvelope(h.newID(), h.clock.Now().UnixMilli(), "poll.deleted", protocol.PollDeleted{PollID: pd.id, DeletedBy: string(from.id)})
		if err != nil {
			h.log.Error("poll_encode", "err", err)
			return
		}
		h.broadcast(OutboundFrame{Bytes: b}, "")
	})
}

// PollListCmd is poll.list: every poll as the sender sees it, in creation order, never null.
type PollListCmd struct{ MemberCmd }

func (c PollListCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	h.respond(&c.MemberCmd, from, protocol.PollList{Polls: h.pollViews(from)})
}
