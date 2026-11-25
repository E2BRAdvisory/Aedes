package signaling

import (
	"context"

	"github.com/E2BRAdvisory/aedes/backend/internal/room"
)

// dispatchSession is the member path of the session.* requests that need the hub (P2-T14):
// session.token.refresh, which re-issues the room-scoped apiToken of the member with the role the hub has for it
// now. session.ping and session.ice_refresh are answered by the router itself (router.go) and never get here;
// session.hello and session.resume are the handshake (handler.go, resume.go).
func (d *HubDispatcher) dispatchSession(submit context.Context, in Inbound, reply *Reply) error {
	if in.Env.Type != "session.token.refresh" {
		return ErrUnhandledType
	}
	return d.dispatchMember(submit, in, reply, func(base room.MemberCmd) room.Command {
		return room.TokenRefreshCmd{MemberCmd: base}
	})
}
