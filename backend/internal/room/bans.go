package room

import (
	"slices"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The ban list of a room (P2-T15, 02 section 5.3.1 step 7 and section 5.6).
//
// A ban records the two things that identify a banned member: the clientUuid of its browser and, when the
// member had a verified identity, that identity (a host user, an OIDC user or a peer JWT). A join is
// denied (room.denied{banned}, no detail: the client is not told which of the two matched) when EITHER matches
// the entry of any ban. So a banned guest that comes back with a new clientUuid is stopped only if it was
// verified, and a banned verified user that comes back under another clientUuid is stopped by its identity.
//
// The identity key is the Principal subject qualified by its source ("oidc:<iss>|<sub>", "jwt:<sub>",
// "host:<name>" already carry the source; the source name is prefixed too, so that the same string from two kinds
// of provider is never the same identity). It is private: neither the clientUuid nor the subject ever appears in
// a frame or in a log line.
//
// Lifetime. The list is room state: it survives a rebuild of the hub (it is in the seed) and it ends with the
// room (an empty room is closed by the reaper after room.idle_ttl, and its hub with it). The specification is
// silent on both; a list that outlived its room would be a store the server does not otherwise have, and the
// bans of MiroTalk (the parity target) are in memory per room too. DECISION TO CONFIRM (3).
//
// The capacity is room.bans_max (500, Config.BansMax). When the list is full NO ban is added and none is dropped
// (dropping the oldest would be a silent unban: a presenter could undo the ban of the host with 500 dummy bans):
// the moderation.ban falls back to a kick, as for a presenter-level target (session.kicked{kind:"kick"}, 4004,
// banned:false), and ban_list_full is logged at Warn, without any identity. The registry has no error code for a
// full list. DECISION TO CONFIRM (4).
//
// room.ban_enabled off (Config.NoBan): the same fallback for every ban, nothing is recorded and step 7 denies nobody.
//
// The list is copy-on-write: a stored slice is never modified, so the rebuild seed shares it by reference.

// BansMaxDefault is room.bans_max of the specification.
const BansMaxDefault = 500

// banEntry is one ban. An empty field matches nothing.
type banEntry struct {
	uuid    string // the clientUuid of the banned member
	subject string // the qualified identity of the banned member; "" when it had none
}

// bansMax is the capacity of the list.
func (h *hub) bansMax() int {
	if h.cfg.BansMax > 0 {
		return h.cfg.BansMax
	}
	return BansMaxDefault
}

// banSubject is the identity key of a principal: "" unless the principal is a verified identity.
func banSubject(pl auth.Principal) string {
	if !auth.HasIdentity(pl) || pl.Subject == "" {
		return ""
	}
	return string(pl.Source) + "|" + pl.Subject
}

// banEntryOf is the entry that banning p would add.
func banEntryOf(p *peer) banEntry {
	return banEntry{uuid: p.clientUUID, subject: banSubject(p.principal)}
}

// banAdmits reports whether a ban of p can take effect now: bans are enabled and the list has room for it (or
// already holds the entry, or p has nothing to match later). It changes nothing; a false answer is the fallback to
// a kick, and a full list is logged (no identity).
func (h *hub) banAdmits(p *peer) bool {
	if h.cfg.NoBan {
		return false
	}
	e := banEntryOf(p)
	if e == (banEntry{}) || (h.st.mod != nil && slices.Contains(h.st.mod.bans, e)) {
		return true
	}
	if limit := h.bansMax(); h.st.mod != nil && len(h.st.mod.bans) >= limit {
		h.log.Warn("ban_list_full", "max", limit)
		return false
	}
	return true
}

// banRecord bans the member p: its clientUuid and its verified identity. It runs on the hub goroutine before
// the member is removed, after banAdmits said yes. A member that has neither (nothing to match later) leaves no
// entry.
func (h *hub) banRecord(p *peer) {
	e := banEntryOf(p)
	if e == (banEntry{}) {
		h.log.Debug("ban_without_key", "target", string(p.id))
		return
	}
	h.banAdd(e)
	h.boShareBan(e) // breakout.go: a ban holds for the whole family of rooms of a breakout session
}

// banAdd puts e in the list unless it is there already or the list is full (copy-on-write, see the head of the file).
func (h *hub) banAdd(e banEntry) {
	m := h.modS()
	if slices.Contains(m.bans, e) || len(m.bans) >= h.bansMax() {
		return
	}
	next := make([]banEntry, 0, len(m.bans)+1)
	m.bans = append(append(next, m.bans...), e)
	h.publishMembers() // the rebuild seed
}

// banned reports whether a join with this clientUuid and identity key matches a ban.
func (m *modState) banned(uuid, subject string) bool {
	if m == nil {
		return false
	}
	for _, e := range m.bans {
		if (uuid != "" && e.uuid == uuid) || (subject != "" && e.subject == subject) {
			return true
		}
	}
	return false
}

// banJoin is step 7 of the join: the join is denied when it matches a ban, unless it is presenter-level by
// configuration (banExempt).
func (h *hub) banJoin(jc *joinState) *joinStop {
	m := h.st.mod
	if h.cfg.NoBan || m == nil || len(m.bans) == 0 || h.banExempt(jc) {
		return nil
	}
	if m.banned(jc.cmd.Session.ClientUUID, banSubject(jc.principal)) {
		return denyWith(protocol.DenyBanned, "")
	}
	return nil
}

// banExempt reports whether the joiner is a presenter by configuration or by credential, which a ban never
// stops (02 section 5.3.1 step 7): the presenter mark of a verified identity (a peer JWT claim, an OIDC
// auth.presenters match), the presenter service token of this room, a breakout ticket with presenter=true, a
// configured host user. Being the first joiner of a fresh room is NOT an exemption (a banned guest does not
// become a presenter by arriving first).
func (h *hub) banExempt(jc *joinState) bool {
	pl := jc.principal
	switch {
	case pl.Presenter && auth.HasIdentity(pl):
		return true
	case jc.cmd.Identity.PresenterRoom != "" && jc.cmd.Identity.PresenterRoom == string(h.id):
		return true
	case jc.ticket != nil && jc.ticket.Presenter:
		return true
	case pl.Source == auth.SourceHostUser:
		return true
	}
	return false
}
