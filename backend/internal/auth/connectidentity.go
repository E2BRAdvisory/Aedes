package auth

import (
	"log/slog"
	"slices"
)

// ConnectIdentity is everything the connect-token mint (P1-T20) resolved and
// captured in the ticket: the identity is established at mint, never at the
// WebSocket. The signaling handler (P2-T07) receives it from the ticket registry
// and hands the Principal, the presenter binding and the join grant to the hub at
// room.join; none of the tokens it was built from travels any further.
type ConnectIdentity struct {
	// Principal is the verified identity (zero value = anonymous, which Mint
	// normalises to Source anonymous). CreateRooms is filled only by the mint,
	// from a verified createRoom service token.
	Principal Principal
	// PresenterRoom is the exact room id a verified presenter service token was
	// issued for ("" when none). It is NOT folded into Principal.Presenter, which
	// is not room-bound: the hub grants the presenter role at room.join only when
	// the room being joined equals PresenterRoom.
	PresenterRoom string
	// JoinGrantRoom is the room of a consumed Mattermost join grant ("" when
	// none): the session may join that room through the secure link.
	JoinGrantRoom string
}

// Clone returns a copy that shares no memory with c.
func (c ConnectIdentity) Clone() ConnectIdentity {
	c.Principal = c.Principal.Clone()
	return c
}

// Equal reports whether a and b describe the same identity.
func (c ConnectIdentity) Equal(o ConnectIdentity) bool {
	return c.PresenterRoom == o.PresenterRoom && c.JoinGrantRoom == o.JoinGrantRoom &&
		c.Principal.Subject == o.Principal.Subject && c.Principal.Name == o.Principal.Name &&
		c.Principal.Email == o.Principal.Email && c.Principal.Presenter == o.Principal.Presenter &&
		c.Principal.Source == o.Principal.Source && c.Principal.LockName == o.Principal.LockName &&
		slices.Equal(c.Principal.Rooms, o.Principal.Rooms) && slices.Equal(c.Principal.CreateRooms, o.Principal.CreateRooms)
}

// LogValue keeps the identity out of the logs but for the Principal's subject
// and source (the rooms are not logged).
func (c ConnectIdentity) LogValue() slog.Value {
	return slog.GroupValue(
		slog.Any("principal", c.Principal),
		slog.Bool("presenter_grant", c.PresenterRoom != ""),
		slog.Bool("join_grant", c.JoinGrantRoom != ""),
	)
}
