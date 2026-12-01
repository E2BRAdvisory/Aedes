package room

import (
	"encoding/json"
	"sort"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The authoritative whiteboard of a room (P2-T20, 02 section 5.10, Fix 4 of 01 section 7.2).
//
// The hub holds the board: the objects, a monotonic room version (+1 per mutation of an object or of the
// background), the flags (open, locked, participant names), the background colour and the room-wide
// undo/redo history of the last 100 object mutations. A client never relays its canvas: it sends whole
// objects (wb.object.upsert / wb.object.remove) and the hub stamps the author from the SESSION (never from
// the payload), the version, and delivers the same copy to every member, the sender included. Late joiners
// receive one wb.snapshot from the hub, in parts.
//
// Messages are member commands (member.go): WbUpsertCmd, WbRemoveCmd, WbSnapshotGetCmd, WbActionCmd and
// the event WbPointerCmd. They trust the payload the router decoded and validated (protocol.WbObjectUpsert:
// plaintext rules, reserved keys stripped, 512 KiB); the hub re-checks only what is state (quotas, lock,
// role) and the size, which costs nothing. A sealed (#clavis) object is opaque: the hub never parses it
// and never logs it, and neither does it log a plaintext one (a board is user content).
//
// Representation and cost. Every stored object is IMMUTABLE and keeps the bytes of its wire form, so that
//
//   - the push that announces an upsert, the element of a snapshot part and the object restored by an undo are
//     the same bytes (only the version, a short suffix, differs): nothing is re-encoded or copied per object
//     after the upsert that created it;
//   - composing a snapshot part is one allocation and a concatenation, whatever the number of objects
//     (the plan of the parts is computed from the lengths alone): the 16 MiB board of the quota costs the hub a
//     few milliseconds, measured by BenchmarkWhiteboardSnapshotCompose, and its allocations do not grow with
//     the number of objects (TestWhiteboardSnapshotComposeAllocationsDoNotGrowWithObjects);
//   - the rebuild seed keeps a REFERENCE to the board (see roomSeed.wb), never a copy of its bytes.
//
// Delivery of a snapshot to a slow link. The outbound queue of a connection holds 4 MiB while a board may
// hold 16: the parts therefore leave in bursts of at most wbBurstBytes, one burst per wbBurstGap on the
// hub clock (a hub timer, so that nothing sleeps and a test drives it). Until the last part is out, the
// live wb frames for that member wait behind it, in order, so that the parts of a snapshot are contiguous
// on the wire and every later frame has a higher version; a member whose wait grows past
// wbHeldMaxFrames / wbHeldMaxBytes (a memory bound, see there) is a slow consumer and is closed (4008), never accumulated. A board
// that fits one burst (almost always) is sent whole by the command that asked for it.
//
// The pace is closed-loop when the connection can say how full its queue is (QueueDepther, signaling.conn does):
// a part is sent only if what is queued plus the part stays under wbQueueBudgetBytes / wbQueueBudgetMsgs, otherwise
// the stream waits for the next tick of the timer, and the frames that waited behind it are flushed only when they fit
// under wbHeldFlushBytes. The fixed burst alone would overflow the 4 MiB queue of a client slower than
// wbBurstBytes per wbBurstGap (about 8 MiB/s), cutting it off with 4008 and, on the resume, starting over. A connection
// that cannot report its depth (a fake, a grace sink) keeps the fixed pace.

// wbTimer (declared with the other timer kinds in hub.go) is the hub timer of the paced delivery of snapshots.

const (
	// wbHistoryMax is the depth of the undo history (02 section 5.10).
	wbHistoryMax = 100
	// wbHistoryMaxBytes bounds the bytes the history keeps alive (replaced and removed objects live on
	// there): the oldest entries are dropped first. The newest entry is always kept.
	wbHistoryMaxBytes = protocol.WbRoomMaxBytes
	// wbPointerMinGap is the minimum gap between two relayed active pointers of one member (parity, 25 ms).
	wbPointerMinGap = 25 * time.Millisecond
	// wbBurstBytes and wbBurstGap pace the parts of a snapshot to one member (see the comment above).
	wbBurstBytes = 2 << 20
	wbBurstGap   = 250 * time.Millisecond
	// wbQueueBudgetBytes and wbQueueBudgetMsgs are the occupancy of the outbound queue of a connection under which
	// the next part of a snapshot may be queued (the queue holds 4 MiB / 512 messages and also carries the live frames
	// and the replies). wbHeldFlushBytes is the same bound for the frames that waited behind the snapshot, which leave
	// the hold a few at a time as the queue drains (see wbPump), not in one go.
	wbQueueBudgetBytes = 2 << 20
	wbQueueBudgetMsgs  = 256
	wbHeldFlushBytes   = 3 << 20
	// wbHeldMaxFrames and wbHeldMaxBytes bound the live frames that wait behind a snapshot in flight. They bound
	// memory (the frames are shared with the other recipients, only the slice is the member's), not the queue: the held
	// frames are released incrementally, so a client that needs a minute for a 16 MiB board while the room draws
	// (tens of upserts per second, each frame needing the next version: they cannot be coalesced) is not cut off. A client
	// that falls this far behind is a slow consumer all the same.
	wbHeldMaxFrames = 4096
	wbHeldMaxBytes  = 8 << 20
	// wbPartOverhead is a generous bound for everything in a wb.snapshot frame that is not an object or the
	// room id and the metadata (envelope members, snapshot head, separators).
	wbPartOverhead = 512
)

var (
	errWbLocked      = &protocol.ErrorBody{Code: protocol.CodeWBLocked, Message: "the whiteboard is locked by a presenter"}
	errWbPointerOff  = &protocol.ErrorBody{Code: protocol.CodeWBPointerDisabled, Message: "participant pointers are off"}
	errWbNotFound    = &protocol.ErrorBody{Code: protocol.CodeWBNotFound, Message: "no such object on the whiteboard", Field: "/payload/objectId"}
	errWbObjectLimit = &protocol.ErrorBody{Code: protocol.CodeWBObjectLimit, Message: "the whiteboard holds the maximum number of objects", Field: "/payload/objectId"}
	errWbTooLarge    = &protocol.ErrorBody{Code: protocol.CodeWBTooLarge, Message: "the object is too large", Field: "/payload/object"}
	errWbFull        = &protocol.ErrorBody{Code: protocol.CodeWBTooLarge, Message: "the whiteboard has reached its size budget", Field: "/payload/object"}
	errWbBadObject   = &protocol.ErrorBody{Code: protocol.CodeProtocolInvalidPayload, Message: "invalid whiteboard object", Field: "/payload/object"}
	errWbBadAction   = &protocol.ErrorBody{Code: protocol.CodeProtocolInvalidPayload, Message: "invalid whiteboard action", Field: "/payload/action"}
)

// ---- the board ----

// wbObj is one object of the board. It is immutable once built: every change makes a new wbObj, which may
// share body with the old one (an object restored by an undo). The snapshot of the history, of a rebuild and
// of a frozen wbSnapshot all point at these values and never copy their bytes.
type wbObj struct {
	id string
	// body is the wire form of the object up to, and not including, the version:
	// {"objectId":…,"authorId":…,"authorName":…,"object":<as transmitted>
	// It is exactly a protocol.WbStoredObject (and a protocol.WbObjectUpserted) once ,"version":N} is appended.
	body []byte
	// size is the length of the object as transmitted: the unit of the quotas.
	size int
	// ver is the room version of the last mutation of this object; z its place in the paint order
	// (assigned at the first insert, kept by every later upsert and by an undo).
	ver, z     uint64
	authorID   PeerID
	authorName string
}

var wbVersionKey = []byte(",\"version\":")

func (o *wbObj) wireLen() int { return len(o.body) + len(wbVersionKey) + wbDigits(o.ver) + 1 }

func (o *wbObj) appendWire(dst []byte) []byte {
	dst = append(dst, o.body...)
	dst = append(dst, wbVersionKey...)
	dst = strconv.AppendUint(dst, o.ver, 10)
	return append(dst, '}')
}

// at returns the same content at another room version.
func (o *wbObj) at(ver uint64) *wbObj {
	c := *o
	c.ver = ver
	return &c
}

func wbDigits(v uint64) int {
	n := 1
	for ; v >= 10; v /= 10 {
		n++
	}
	return n
}

// wbQuote is the JSON string of s, without HTML escaping (see marshalPlain).
func wbQuote(s string) []byte { return appendJSONString(nil, s) }

// appendJSONString appends the JSON string of s to dst, without HTML escaping. An identifier (printable
// ASCII without a quote or a backslash, which is what ids and room slugs are) is copied as it is; anything else,
// a display name for one, goes through the encoder.
func appendJSONString(dst []byte, s string) []byte {
	for i := 0; i < len(s); i++ {
		if c := s[i]; c < 0x20 || c >= 0x7f || c == '"' || c == '\\' {
			b, err := marshalPlain(s)
			if err != nil {
				return append(dst, `""`...) // unreachable: a Go string always encodes
			}
			return append(dst, b...)
		}
	}
	dst = append(dst, '"')
	dst = append(dst, s...)
	return append(dst, '"')
}

// wbBody builds the immutable part of the wire form of an object (see wbObj.body).
func wbBody(id string, author PeerID, name string, raw []byte) []byte {
	b := make([]byte, 0, len(raw)+len(id)+len(author)+len(name)+96)
	b = append(b, `{"objectId":`...)
	b = appendJSONString(b, id)
	b = append(b, `,"authorId":`...)
	b = appendJSONString(b, string(author))
	b = append(b, `,"authorName":`...)
	b = appendJSONString(b, name)
	b = append(b, `,"object":`...)
	return append(b, raw...)
}

// wbAuthorName is the label stamped on an object: the display name of the author, at most 40 code points.
func wbAuthorName(name string) string {
	if utf8.RuneCountInString(name) <= protocol.WbAuthorNameMaxLen {
		return name
	}
	return string([]rune(name)[:protocol.WbAuthorNameMaxLen])
}

type wbMutKind uint8

const (
	wbMutUpsert wbMutKind = iota + 1
	wbMutRemove
	wbMutClear
)

// wbMut is one entry of the history: enough to apply its inverse and to redo it.
type wbMut struct {
	kind wbMutKind
	id   string
	// before and after are the object before and after an upsert (before is nil for a new object) or the
	// removed object (before) of a remove. cleared lists, in paint order, the objects a clear removed.
	before, after *wbObj
	cleared       []*wbObj
}

func (m *wbMut) bytes() int {
	n := 0
	if m.before != nil {
		n += m.before.size
	}
	if m.after != nil {
		n += m.after.size
	}
	for _, o := range m.cleared {
		n += o.size
	}
	return n
}

// wbBoard is the state of the whiteboard of one room. Only the hub goroutine touches it; the rebuild seed
// holds a reference to it (the old hub has finished when the successor starts: the ownership is handed over).
type wbBoard struct {
	objs    map[string]*wbObj
	bytes   int
	version uint64
	zseq    uint64

	bg                  string
	locked, names, open bool

	// undo and redo are the history; histBytes the bytes of both.
	undo, redo []wbMut
	histBytes  int

	// order is the objects in paint order, rebuilt when orderOK is false. A built slice is never modified,
	// so a frozen snapshot may keep it.
	order   []*wbObj
	orderOK bool

	// lastPtr is the time of the last pointer relayed per member (the 25 ms gap).
	lastPtr map[PeerID]time.Time

	// streams are the snapshots in flight to a member (paced delivery).
	streams map[PeerID]*wbStream
	armed   bool

	// dirty is set while a mutation is being applied: a panic there leaves it set and the next command
	// repairs the derived fields from the objects (see repair).
	dirty bool
	// savedMark: this board set roomState.hasSaved (and is the one that may clear it).
	savedMark bool
}

func newWbBoard() *wbBoard { return &wbBoard{objs: make(map[string]*wbObj)} }

func (b *wbBoard) meta() protocol.WbMeta {
	return protocol.WbMeta{
		Version: b.version, ObjectCount: len(b.objs), BgColor: b.bg,
		Locked: b.locked, ParticipantNames: b.names, Open: b.open,
	}
}

func (b *wbBoard) put(o *wbObj) {
	if prev := b.objs[o.id]; prev != nil {
		b.bytes -= prev.size
	}
	b.objs[o.id] = o
	b.bytes += o.size
	b.orderOK = false
}

func (b *wbBoard) del(id string) {
	if prev := b.objs[id]; prev != nil {
		b.bytes -= prev.size
		delete(b.objs, id)
		b.orderOK = false
	}
}

func (b *wbBoard) clearAll() {
	clear(b.objs)
	b.bytes = 0
	b.orderOK = false
}

// sorted lists the objects in paint order. The slice is shared and must not be modified.
func (b *wbBoard) sorted() []*wbObj {
	if !b.orderOK {
		s := make([]*wbObj, 0, len(b.objs))
		for _, o := range b.objs {
			s = append(s, o)
		}
		sort.Slice(s, func(i, j int) bool { return s[i].z < s[j].z })
		b.order, b.orderOK = s, true
	}
	return b.order
}

// record puts a new mutation in the history: the redo stack is dropped, the oldest entries go when the
// depth or the byte budget is exceeded (the newest entry is always kept).
func (b *wbBoard) record(m wbMut) {
	for i := range b.redo {
		b.histBytes -= b.redo[i].bytes()
	}
	b.redo = nil
	b.undo = append(b.undo, m)
	b.histBytes += m.bytes()
	for len(b.undo) > 1 && (len(b.undo) > wbHistoryMax || b.histBytes > wbHistoryMaxBytes) {
		b.histBytes -= b.undo[0].bytes()
		b.undo[0] = wbMut{}
		b.undo = b.undo[1:]
	}
}

// repair recomputes everything derived from the objects after a command that panicked in the middle of a
// mutation: the totals, the version (never below an object's), the order; the history is dropped (it
// may describe a half applied change) and so are the snapshots in flight.
func (b *wbBoard) repair() {
	b.bytes = 0
	for _, o := range b.objs {
		b.bytes += o.size
		b.version = max(b.version, o.ver)
		b.zseq = max(b.zseq, o.z)
	}
	b.undo, b.redo, b.histBytes = nil, nil, 0
	b.orderOK = false
	b.streams, b.armed = nil, false
	b.dirty = false
}

// ---- access from the hub ----

// board returns the board of the room, creating it on first use. It also repairs a board that a panic left
// half mutated and makes sure the pacing timer has its handler (a rebuilt hub adopts a board it did not make).
func (h *hub) board() *wbBoard {
	b := h.st.wb
	if b == nil {
		b = newWbBoard()
		h.st.wb = b
		h.st.lastGood.wb = b // the seed of a rebuild keeps the reference, never a copy (see roomSeed.wb)
	}
	if b.dirty {
		h.log.Error("wb_repair", "objects", len(b.objs))
		b.repair()
	}
	if h.st.handlers[wbTimer] == nil {
		h.st.handlers[wbTimer] = h.wbPace
	}
	return b
}

// adoptWb is the successor hub's side of the rebuild: it takes the board of the seed (nil: none). The
// streams and the pointer clocks are of the old connections and start over; a board that was being
// mutated when the old hub died is repaired by its first use.
func adoptWb(b *wbBoard) *wbBoard {
	if b == nil {
		return nil
	}
	b.streams, b.armed, b.lastPtr = nil, false, nil
	return b
}

// wbMeta is the board metadata of room.joined (the zero value for a room that never had a board).
func (h *hub) wbMeta() protocol.WbMeta {
	if b := h.st.wb; b != nil {
		return b.meta()
	}
	return protocol.WbMeta{}
}

// wbAutoSnapshot sends the snapshot that follows a room.joined (a join, a lobby admission, a rebuild and, for the
// resume task, a resumed session): exactly one, only when the board has objects. Call it after the
// room.joined frame was queued on the connection of p, so that the parts follow it.
func (h *hub) wbAutoSnapshot(p *peer) {
	if h.st.wb == nil || p == nil || len(h.st.wb.objs) == 0 {
		return
	}
	b := h.board() // repairs a board a panic left half mutated
	h.wbStartStream(p, b.freeze(h, false))
}

// wbSyncSaved keeps roomState.hasSaved true while the board holds objects (the room is then not new when
// somebody joins an empty hub), and clears it again only if this board set it.
func (h *hub) wbSyncSaved(b *wbBoard) {
	switch {
	case len(b.objs) > 0 && !h.st.hasSaved:
		h.st.hasSaved, b.savedMark = true, true
		h.publishMembers()
	case len(b.objs) == 0 && b.savedMark:
		h.st.hasSaved, b.savedMark = false, false
		h.publishMembers()
	}
}

// ---- frames ----

// wbEnvelope wraps an encoded payload in an envelope by concatenation (a board frame is up to 1 MiB: it is
// not encoded twice). payload MUST be valid JSON.
func (h *hub) wbEnvelope(typ protocol.MessageType, sender PeerID, payload []byte) []byte {
	b := make([]byte, 0, len(payload)+256)
	b = append(b, `{"id":`...)
	b = appendJSONString(b, h.newID())
	b = append(b, `,"type":`...)
	b = appendJSONString(b, string(typ))
	b = append(b, `,"roomId":`...)
	b = appendJSONString(b, string(h.id))
	if sender != "" {
		b = append(b, `,"senderId":`...)
		b = appendJSONString(b, string(sender))
	}
	b = append(b, `,"payload":`...)
	b = append(b, payload...)
	b = append(b, `,"timestamp":`...)
	b = strconv.AppendInt(b, h.clock.Now().UnixMilli(), 10)
	return append(b, '}')
}

// wbJSONFrame encodes payload and wraps it.
func (h *hub) wbJSONFrame(typ protocol.MessageType, sender PeerID, payload any) ([]byte, error) {
	raw, err := marshalPlain(payload)
	if err != nil {
		return nil, err
	}
	return h.wbEnvelope(typ, sender, raw), nil
}

// wbFanout queues a frame on every member except one, in peer-id order. A member with a snapshot in
// flight gets it after the last part (a droppable frame, a pointer, is skipped for it); a member whose wait
// is over the bound is closed as a slow consumer.
func (h *hub) wbFanout(frame []byte, droppable bool, except PeerID) {
	b := h.st.wb
	for _, p := range h.sortedPeersByID() {
		if p.id == except {
			continue
		}
		if st := b.streams[p.id]; st != nil {
			if st.session != p.session {
				delete(b.streams, p.id) // a stream of an earlier session of this id
			} else {
				if droppable {
					continue
				}
				if !st.hold(OutboundFrame{Bytes: frame}) {
					delete(b.streams, p.id)
					h.metrics.SendDropped()
					p.conn.Close(protocol.CloseSlowConsumer, "slow_consumer")
				}
				continue
			}
		}
		h.sendTo(p, OutboundFrame{Bytes: frame, Droppable: droppable})
	}
}

// sortedPeersByID lists the members in peer-id order (the order of broadcast).
func (h *hub) sortedPeersByID() []*peer {
	out := make([]*peer, 0, len(h.st.peers))
	for _, p := range h.st.peers {
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].id < out[j].id })
	return out
}

// ---- snapshots ----

// wbPart is a run of objects of a snapshot and the length of their wire forms with the commas.
type wbPart struct{ lo, hi, size int }

// wbSnapshot is the board frozen at one version: the objects in paint order (a shared immutable slice) and
// the plan of the parts, which is computed from the lengths alone. The frames are composed on demand.
type wbSnapshot struct {
	id      string
	version uint64
	meta    []byte
	roomQ   []byte
	objs    []*wbObj
	parts   []wbPart
	// cache keeps the composed frames for several members of one command (the undo of a clear).
	cache bool
	built [][]byte
}

// freeze plans a snapshot of the current board. cache: the frames are shared by several recipients.
func (b *wbBoard) freeze(h *hub, cache bool) *wbSnapshot {
	meta, err := marshalPlain(b.meta())
	if err != nil {
		meta = []byte("{}") // unreachable: a struct of numbers, strings and flags
	}
	s := &wbSnapshot{id: h.newID(), version: b.version, meta: meta, roomQ: wbQuote(string(h.id)), objs: b.sorted(), cache: cache}
	limit := protocol.OutboundEnvelopeMaxBytes - (wbPartOverhead + len(s.meta) + len(s.roomQ))
	lo, size := 0, 0
	for i, o := range s.objs {
		add := o.wireLen()
		if i > lo {
			add++ // the comma
			if size+add > limit {
				s.parts = append(s.parts, wbPart{lo, i, size})
				lo, size, add = i, 0, o.wireLen()
			}
		}
		size += add
	}
	s.parts = append(s.parts, wbPart{lo, len(s.objs), size})
	if cache {
		s.built = make([][]byte, len(s.parts))
	}
	return s
}

// frame composes part i (0-based): one allocation of the exact size and a concatenation.
func (s *wbSnapshot) frame(h *hub, i int) []byte {
	if s.cache && s.built[i] != nil {
		return s.built[i]
	}
	pt := s.parts[i]
	head := make([]byte, 0, 128+len(s.meta))
	head = append(head, `{"snapshotId":`...)
	head = appendJSONString(head, s.id)
	head = append(head, `,"version":`...)
	head = strconv.AppendUint(head, s.version, 10)
	head = append(head, `,"part":`...)
	head = strconv.AppendInt(head, int64(i+1), 10)
	head = append(head, `,"parts":`...)
	head = strconv.AppendInt(head, int64(len(s.parts)), 10)
	if i == 0 {
		head = append(head, `,"meta":`...)
		head = append(head, s.meta...)
	}
	head = append(head, `,"objects":[`...)

	pre := make([]byte, 0, 96+len(s.roomQ))
	pre = append(pre, `{"id":`...)
	pre = appendJSONString(pre, h.newID())
	pre = append(pre, `,"type":"wb.snapshot","roomId":`...)
	pre = append(pre, s.roomQ...)
	pre = append(pre, `,"payload":`...)
	post := make([]byte, 0, 32)
	post = append(post, `,"timestamp":`...)
	post = strconv.AppendInt(post, h.clock.Now().UnixMilli(), 10)
	post = append(post, '}')

	buf := make([]byte, 0, len(pre)+len(head)+pt.size+2+len(post))
	buf = append(buf, pre...)
	buf = append(buf, head...)
	for j := pt.lo; j < pt.hi; j++ {
		if j > pt.lo {
			buf = append(buf, ',')
		}
		buf = s.objs[j].appendWire(buf)
	}
	buf = append(buf, ']', '}')
	buf = append(buf, post...)
	if s.cache {
		s.built[i] = buf
	}
	return buf
}

// wbStream is a snapshot in flight to one member.
type wbStream struct {
	session   SessionID
	snap      *wbSnapshot
	next      int
	nextAt    time.Time
	held      []OutboundFrame
	heldBytes int
}

func (st *wbStream) hold(f OutboundFrame) bool {
	if len(st.held) >= wbHeldMaxFrames || st.heldBytes+len(f.Bytes) > wbHeldMaxBytes {
		return false
	}
	st.held = append(st.held, f)
	st.heldBytes += len(f.Bytes)
	return true
}

// wbStartStream starts (or restarts: a newer snapshot supersedes the one in flight, and the frames that
// waited behind it, which it includes) the delivery of s to p. The first burst goes out now.
func (h *hub) wbStartStream(p *peer, s *wbSnapshot) {
	b := h.board()
	delete(b.streams, p.id)
	st := &wbStream{session: p.session, snap: s}
	if h.wbPump(st, p) {
		return
	}
	if b.streams == nil {
		b.streams = make(map[PeerID]*wbStream)
	}
	b.streams[p.id] = st
	h.wbArm(b)
}

// wbPump sends the next burst of a stream: at least one part, then as many as fit wbBurstBytes. It reports
// whether the stream is over (every part sent and the frames that waited flushed, or the member is
// being closed as a slow consumer); otherwise the next burst is due after wbBurstGap.
func (h *hub) wbPump(st *wbStream, p *peer) bool {
	sent := 0
	qd, _ := p.conn.(QueueDepther)
	for st.next < len(st.snap.parts) {
		size := st.snap.parts[st.next].size
		if sent > 0 && sent+size > wbBurstBytes {
			st.nextAt = h.clock.Now().Add(wbBurstGap)
			return false
		}
		if qd != nil {
			// Closed loop: the queue of this client has not drained enough for the next part yet.
			if msgs, bytes := qd.QueueDepth(); bytes+size+wbPartOverhead > wbQueueBudgetBytes || msgs >= wbQueueBudgetMsgs {
				st.nextAt = h.clock.Now().Add(wbBurstGap)
				return false
			}
		}
		f := st.snap.frame(h, st.next)
		if !h.sendTo(p, OutboundFrame{Bytes: f}) {
			return true
		}
		sent += len(f)
		st.next++
	}
	// The frames that waited, in order (each one is the next version of the board: none can be skipped or merged).
	// With a queue to look at they leave as the queue has room; the rest stays held, and so does every new live frame
	// (wbFanout), until the hold is empty.
	for len(st.held) > 0 {
		f := st.held[0]
		if qd != nil {
			if msgs, bytes := qd.QueueDepth(); bytes+len(f.Bytes) > wbHeldFlushBytes || msgs >= wbQueueBudgetMsgs*3/2 {
				st.nextAt = h.clock.Now().Add(wbBurstGap)
				return false
			}
		}
		st.held[0] = OutboundFrame{}
		st.held = st.held[1:]
		st.heldBytes -= len(f.Bytes)
		if !h.sendTo(p, f) {
			break // the member is being closed as a slow consumer
		}
	}
	st.held, st.heldBytes = nil, 0
	return true
}

// wbArm arms the pacing timer for the earliest stream due, unless it is armed.
func (h *hub) wbArm(b *wbBoard) {
	if b.armed || len(b.streams) == 0 {
		return
	}
	var first time.Time
	for _, st := range b.streams {
		if first.IsZero() || st.nextAt.Before(first) {
			first = st.nextAt
		}
	}
	d := first.Sub(h.clock.Now())
	if d < time.Millisecond {
		d = time.Millisecond
	}
	h.schedule(wbTimer, d)
	b.armed = true
}

// wbPace is the handler of the pacing timer: one burst for every stream that is due.
func (h *hub) wbPace() {
	b := h.st.wb
	if b == nil {
		return
	}
	b.armed = false
	now := h.clock.Now()
	ids := make([]PeerID, 0, len(b.streams))
	for id := range b.streams {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	for _, id := range ids {
		st := b.streams[id]
		p := h.st.peers[id]
		if p == nil || p.session != st.session {
			delete(b.streams, id) // the member left (or came back as another session): nothing to finish
			continue
		}
		if st.nextAt.After(now) {
			continue
		}
		if h.wbPump(st, p) {
			delete(b.streams, id)
		}
	}
	h.wbArm(b)
}

// wbBroadcastSnapshot sends the current board to every member (the undo of a clear restores a board
// that would otherwise take one push per object).
func (h *hub) wbBroadcastSnapshot(b *wbBoard) {
	s := b.freeze(h, true)
	for _, p := range h.sortedPeersByID() {
		h.wbStartStream(p, s)
	}
}

// ---- commands ----

// WbSnapshotGetCmd is wb.snapshot.get: a member that saw a version gap asks for the whole board. It is a
// request: the ack carries {snapshotId, version, parts}, and the parts follow it (after the ack, on the
// connection of the member). The parts are not remembered for the retry of the request: only the ack is.
type WbSnapshotGetCmd struct{ MemberCmd }

func (c WbSnapshotGetCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	s := h.board().freeze(h, false)
	h.respond(&c.MemberCmd, from, protocol.WbSnapshotGetResult{SnapshotID: s.id, Version: s.version, Parts: len(s.parts)})
	if p := h.memberOf(c.Session); p != nil { // not h.sender: it would answer the command a second time
		h.wbStartStream(p, s)
	}
}

// WbUpsertCmd is wb.object.upsert: create or replace an object. A request: the push (the object with its
// version and the author stamped from the session) goes to every member, the sender included, before the ack
// {version}. Object is the payload as validated by the router (plaintext sanitised, or a sealed wrapper).
type WbUpsertCmd struct {
	MemberCmd
	ObjectID string
	Object   protocol.Sealable
}

func (c WbUpsertCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	b := h.board()
	if b.locked && !from.role.PresenterLevel() {
		h.refuse(&c.MemberCmd, errWbLocked)
		return
	}
	n := len(c.Object)
	switch {
	case c.ObjectID == "" || n == 0 || !wbIsObject(c.Object):
		h.refuse(&c.MemberCmd, errWbBadObject)
		return
	case n > quota(h.cfg.WbObjectBytesMax, protocol.WbObjectMaxBytes): // room.whiteboard.max_object_bytes
		h.refuse(&c.MemberCmd, errWbTooLarge)
		return
	}
	prev := b.objs[c.ObjectID]
	if prev == nil && len(b.objs) >= quota(h.cfg.WbObjectsMax, protocol.WbObjectsMax) { // room.whiteboard.max_objects
		h.refuse(&c.MemberCmd, errWbObjectLimit)
		return
	}
	total := b.bytes + n
	if prev != nil {
		total -= prev.size
	}
	if total > quota(h.cfg.WbRoomBytesMax, protocol.WbRoomMaxBytes) { // room.whiteboard.max_bytes
		h.refuse(&c.MemberCmd, errWbFull)
		return
	}
	v := b.version + 1
	o := &wbObj{
		id: c.ObjectID, size: n, ver: v, authorID: from.id, authorName: wbAuthorName(from.name),
	}
	o.body = wbBody(o.id, o.authorID, o.authorName, c.Object)
	if prev != nil {
		o.z = prev.z
	}
	frame := h.wbEnvelope("wb.object.upsert", from.id, o.appendWire(make([]byte, 0, o.wireLen())))

	b.dirty = true
	if prev == nil {
		b.zseq++
		o.z = b.zseq
	}
	b.put(o)
	b.version = v
	b.record(wbMut{kind: wbMutUpsert, id: o.id, before: prev, after: o})
	b.dirty = false
	h.wbSyncSaved(b)
	h.respond(&c.MemberCmd, from, protocol.WbVersionResult{Version: v}, func() { h.wbFanout(frame, false, "") })
}

// WbRemoveCmd is wb.object.remove. An object that is not on the board is wb.not_found: the retry of a
// removal whose ack was lost is answered from the dedupe cache of the session and never gets here.
type WbRemoveCmd struct {
	MemberCmd
	ObjectID string
}

func (c WbRemoveCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	b := h.board()
	if b.locked && !from.role.PresenterLevel() {
		h.refuse(&c.MemberCmd, errWbLocked)
		return
	}
	prev := b.objs[c.ObjectID]
	if prev == nil {
		h.refuse(&c.MemberCmd, errWbNotFound)
		return
	}
	v := b.version + 1
	frame, err := h.wbJSONFrame("wb.object.remove", from.id, protocol.WbObjectRemoved{ObjectID: c.ObjectID, Version: v})
	if err != nil {
		h.log.Error("wb_encode", "type", "wb.object.remove", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	b.dirty = true
	b.del(c.ObjectID)
	b.version = v
	b.record(wbMut{kind: wbMutRemove, id: c.ObjectID, before: prev})
	b.dirty = false
	h.wbSyncSaved(b)
	h.respond(&c.MemberCmd, from, protocol.WbVersionResult{Version: v}, func() { h.wbFanout(frame, false, "") })
}

// WbPointerCmd is wb.pointer, an event: the live pointer of a member, relayed to the others (sender from
// senderId, droppable) only while the presenters have the participant names on, and, while the board is
// locked, only from a presenter-level member. Active pointers closer than 25 ms (hub clock) to the last
// one relayed are dropped silently.
type WbPointerCmd struct {
	MemberCmd
	Pointer protocol.WbPointer
}

func (c WbPointerCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil {
		return
	}
	b := h.board()
	if !b.names {
		h.refuse(&c.MemberCmd, errWbPointerOff)
		return
	}
	if b.locked && !from.role.PresenterLevel() {
		h.refuse(&c.MemberCmd, errWbLocked)
		return
	}
	now := h.clock.Now()
	if c.Pointer.Active {
		if last, ok := b.lastPtr[from.id]; ok && now.Sub(last) < wbPointerMinGap {
			h.complete(&c.MemberCmd)
			return
		}
	}
	frame, err := h.encodeRelay(from, "wb.pointer", c.ID, "", c.Pointer)
	if err != nil {
		h.log.Error("wb_encode", "type", "wb.pointer", "err", err)
		h.refuse(&c.MemberCmd, errInternal)
		return
	}
	if b.lastPtr == nil {
		b.lastPtr = make(map[PeerID]time.Time)
	}
	if c.Pointer.Active { // a hidden pointer always passes and does not reopen the gap of the next active one
		b.lastPtr[from.id] = now
	}
	if len(b.lastPtr) > 2*len(h.st.peers)+8 { // members that left
		for id := range b.lastPtr {
			if h.st.peers[id] == nil {
				delete(b.lastPtr, id)
			}
		}
	}
	h.wbFanout(frame, true, from.id)
	h.complete(&c.MemberCmd)
}

// WbActionCmd is wb.action, presenter-level only (the role is read from the hub's member table): bgcolor,
// undo, redo, clear, open, close, lock, unlock and participant_names. A request: the pushes go to every
// member, the sender included, before the ack {version}.
type WbActionCmd struct {
	MemberCmd
	Action protocol.WbAction
}

func (c WbActionCmd) exec(h *hub) {
	from := h.sender(&c.MemberCmd)
	if from == nil || !h.needPresenter(&c.MemberCmd, from) {
		return
	}
	b := h.board()
	a := c.Action
	switch a.Action {
	case protocol.WbActionBgColor:
		if !wbHexColor(a.Color) {
			h.refuse(&c.MemberCmd, errWbBadAction)
			return
		}
		v := b.version + 1
		frame, ok := h.wbActionFrame(&c.MemberCmd, from, protocol.WbAction{Action: a.Action, Color: a.Color, Version: v})
		if !ok {
			return
		}
		b.dirty = true
		b.bg, b.version = a.Color, v
		b.dirty = false
		h.respondVersion(&c.MemberCmd, from, b, frame)
	case protocol.WbActionClear:
		h.wbClear(&c.MemberCmd, from, b)
	case protocol.WbActionUndo:
		h.wbUndoRedo(&c.MemberCmd, from, b, true)
	case protocol.WbActionRedo:
		h.wbUndoRedo(&c.MemberCmd, from, b, false)
	case protocol.WbActionOpen, protocol.WbActionClose, protocol.WbActionLock, protocol.WbActionUnlock:
		frame, ok := h.wbActionFrame(&c.MemberCmd, from, protocol.WbAction{Action: a.Action})
		if !ok {
			return
		}
		switch a.Action {
		case protocol.WbActionOpen:
			b.open = true
		case protocol.WbActionClose:
			b.open = false
		case protocol.WbActionLock:
			b.locked = true
		default:
			b.locked = false
		}
		h.respondVersion(&c.MemberCmd, from, b, frame)
	case protocol.WbActionParticipantNames:
		if a.Enabled == nil {
			h.refuse(&c.MemberCmd, errWbBadAction)
			return
		}
		frame, ok := h.wbActionFrame(&c.MemberCmd, from, protocol.WbAction{Action: a.Action, Enabled: a.Enabled})
		if !ok {
			return
		}
		b.names = *a.Enabled
		h.respondVersion(&c.MemberCmd, from, b, frame)
	default:
		h.refuse(&c.MemberCmd, errWbBadAction)
	}
}

// wbActionFrame encodes a wb.action push; on failure it has answered the command.
func (h *hub) wbActionFrame(c *MemberCmd, from *peer, a protocol.WbAction) ([]byte, bool) {
	frame, err := h.wbJSONFrame("wb.action", from.id, a)
	if err != nil {
		h.log.Error("wb_encode", "type", "wb.action", "err", err)
		h.refuse(c, errInternal)
		return nil, false
	}
	return frame, true
}

// respondVersion answers an action with the current version after pushing frame to every member.
func (h *hub) respondVersion(c *MemberCmd, from *peer, b *wbBoard, frame []byte) {
	h.respond(c, from, protocol.WbVersionResult{Version: b.version}, func() { h.wbFanout(frame, false, "") })
}

func (h *hub) wbClear(c *MemberCmd, from *peer, b *wbBoard) {
	if len(b.objs) == 0 { // nothing to clear: no mutation, no version
		h.respond(c, from, protocol.WbVersionResult{Version: b.version})
		return
	}
	v := b.version + 1
	frame, ok := h.wbActionFrame(c, from, protocol.WbAction{Action: protocol.WbActionClear, Version: v})
	if !ok {
		return
	}
	cleared := b.sorted() // immutable: the history keeps it
	b.dirty = true
	b.clearAll()
	b.version = v
	b.record(wbMut{kind: wbMutClear, cleared: cleared})
	b.dirty = false
	h.wbSyncSaved(b)
	h.respondVersion(c, from, b, frame)
}

// wbUndoRedo applies the inverse (undo) or the repetition (redo) of the last mutation of the room's
// history as ONE new version, and delivers: wb.action{undo|redo} (no version of its own), then the
// resulting change: the object upsert or remove with the new version, wb.action{clear, version}, or, when an
// undo restores a whole clear, the snapshot of the board (one frame per object would not fit the queues).
// With nothing to undo it answers the current version and pushes nothing.
func (h *hub) wbUndoRedo(c *MemberCmd, from *peer, b *wbBoard, undo bool) {
	stack, other := &b.undo, &b.redo
	kind := protocol.WbActionUndo
	if !undo {
		stack, other = &b.redo, &b.undo
		kind = protocol.WbActionRedo
	}
	if len(*stack) == 0 {
		h.respond(c, from, protocol.WbVersionResult{Version: b.version})
		return
	}
	m := (*stack)[len(*stack)-1]
	v := b.version + 1

	var put *wbObj
	var del string
	var putAll []*wbObj
	delAll := false
	switch {
	case m.kind == wbMutUpsert && undo && m.before == nil:
		del = m.id
	case m.kind == wbMutUpsert && undo:
		put = m.before.at(v)
	case m.kind == wbMutUpsert:
		put = m.after.at(v)
	case m.kind == wbMutRemove && undo:
		put = m.before.at(v)
	case m.kind == wbMutRemove:
		del = m.id
	case m.kind == wbMutClear && undo:
		putAll = m.cleared
	default:
		delAll = true
	}

	toast, ok := h.wbActionFrame(c, from, protocol.WbAction{Action: kind})
	if !ok {
		return
	}
	var effect []byte
	switch {
	case put != nil:
		effect = h.wbEnvelope("wb.object.upsert", from.id, put.appendWire(make([]byte, 0, put.wireLen())))
	case del != "":
		f, err := h.wbJSONFrame("wb.object.remove", from.id, protocol.WbObjectRemoved{ObjectID: del, Version: v})
		if err != nil {
			h.log.Error("wb_encode", "type", "wb.object.remove", "err", err)
			h.refuse(c, errInternal)
			return
		}
		effect = f
	case delAll:
		f, err := h.wbJSONFrame("wb.action", from.id, protocol.WbAction{Action: protocol.WbActionClear, Version: v})
		if err != nil {
			h.log.Error("wb_encode", "type", "wb.action", "err", err)
			h.refuse(c, errInternal)
			return
		}
		effect = f
	}

	b.dirty = true
	switch {
	case put != nil:
		b.put(put)
	case del != "":
		b.del(del)
	case delAll:
		b.clearAll()
	default:
		for _, o := range putAll {
			b.put(o.at(v))
		}
	}
	b.version = v
	(*stack)[len(*stack)-1] = wbMut{}
	*stack = (*stack)[:len(*stack)-1]
	*other = append(*other, m)
	b.dirty = false
	h.wbSyncSaved(b)
	h.respond(c, from, protocol.WbVersionResult{Version: v}, func() {
		h.wbFanout(toast, false, "")
		if effect != nil {
			h.wbFanout(effect, false, "")
		} else {
			h.wbBroadcastSnapshot(b)
		}
	})
}

// wbIsObject reports whether raw is one JSON object (a plaintext Fabric object or a sealed wrapper). The
// router checked it already; the hub keeps the check because the frames it composes are concatenations, and
// a value that is not valid JSON would corrupt every frame that carries it.
func wbIsObject(raw []byte) bool {
	for _, c := range raw {
		switch c {
		case ' ', '\t', '\r', '\n':
			continue
		}
		return c == '{' && json.Valid(raw)
	}
	return false
}

// wbHexColor reports whether s is #rrggbb.
func wbHexColor(s string) bool {
	if len(s) != 7 || s[0] != '#' {
		return false
	}
	for i := 1; i < 7; i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') && (c < 'A' || c > 'F') {
			return false
		}
	}
	return true
}

var (
	_ executor = WbSnapshotGetCmd{}
	_ executor = WbUpsertCmd{}
	_ executor = WbRemoveCmd{}
	_ executor = WbPointerCmd{}
	_ executor = WbActionCmd{}
)
