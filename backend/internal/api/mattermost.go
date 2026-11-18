package api

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/webhook"
)

const (
	// JoinGrantCookie is the cookie that carries the Mattermost join grant.
	JoinGrantCookie = "aedes_join_grant"
	// JoinGrantPath scopes the cookie to the connect-token mint (R1).
	JoinGrantPath = "/api/v1/session"
	// JoinGrantTTL is the lifetime of a grant.
	JoinGrantTTL = 2 * time.Minute

	joinGrantMax        = 10000
	joinGrantPerRoomMax = 50
	roomTokenMaxBytes   = 2048
)

// ErrGrantsFull is returned by JoinGrants.Issue when the store is saturated.
var ErrGrantsFull = errors.New("api: join grant store is full")

// JoinGrants is the in-memory store of one-time Mattermost join grants: opaque
// 32-byte values bound to a room. GET /mattermost/join/{roomToken} issues one;
// the connect-token mint (P1-T20) calls Consume and folds the room into the
// Principal. It is not room state, so a mutex is appropriate.
//
// The Mattermost link is posted in a channel, so several people open the same
// token: every GET gets its own grant and grants never replace each other. Each
// grant is single use, has a high-entropy value that is stored only as its
// SHA-256, and expires after JoinGrantTTL. A room token maps to exactly one
// room, so the abuse bound is per room: at most joinGrantPerRoomMax live
// grants per room and joinGrantMax overall. At a cap Issue first drops the
// expired grants and, if still full, refuses (ErrGrantsFull); it never evicts a
// live grant.
type JoinGrants struct {
	mu     sync.Mutex
	byHash map[[32]byte]joinGrant // SHA-256(value) -> grant
	byRoom map[string]int         // room -> live grants
	now    func() time.Time
}

type joinGrant struct {
	room string
	exp  time.Time
}

// NewJoinGrants builds the store; now nil means time.Now.
func NewJoinGrants(now func() time.Time) *JoinGrants {
	if now == nil {
		now = time.Now
	}
	return &JoinGrants{byHash: map[[32]byte]joinGrant{}, byRoom: map[string]int{}, now: now}
}

// Len returns the number of stored grants (tests, metrics).
func (g *JoinGrants) Len() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.byHash)
}

func (g *JoinGrants) drop(h [32]byte) {
	e, ok := g.byHash[h]
	if !ok {
		return
	}
	delete(g.byHash, h)
	if g.byRoom[e.room]--; g.byRoom[e.room] <= 0 {
		delete(g.byRoom, e.room)
	}
}

// Issue creates a grant for room and returns its opaque value.
//
//aedes:secret-result
func (g *JoinGrants) Issue(room string) (string, error) {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	v := base64.RawURLEncoding.EncodeToString(b[:])
	h := sha256.Sum256([]byte(v))
	now := g.now()
	g.mu.Lock()
	defer g.mu.Unlock()
	if len(g.byHash) >= joinGrantMax || g.byRoom[room] >= joinGrantPerRoomMax {
		for k, e := range g.byHash {
			if !now.Before(e.exp) {
				g.drop(k)
			}
		}
		if len(g.byHash) >= joinGrantMax || g.byRoom[room] >= joinGrantPerRoomMax {
			return "", ErrGrantsFull
		}
	}
	g.byHash[h] = joinGrant{room: room, exp: now.Add(JoinGrantTTL)}
	g.byRoom[room]++
	return v, nil
}

// Consume removes the grant and returns its room; an unknown, used or expired
// value returns false. A grant works exactly once.
func (g *JoinGrants) Consume(value string) (string, bool) {
	h := sha256.Sum256([]byte(value))
	g.mu.Lock()
	defer g.mu.Unlock()
	e, ok := g.byHash[h]
	if !ok {
		return "", false
	}
	g.drop(h)
	if !g.now().Before(e.exp) {
		return "", false
	}
	return e.room, true
}

// MattermostOptions configure RegisterMattermost.
type MattermostOptions struct {
	IntegrationOptions
	// Tokens issues and verifies the 15-minute room token. Required.
	Tokens *auth.ServiceTokens
	// Grants stores the join grants; shared with the connect-token mint. Required.
	Grants *JoinGrants
}

// RegisterMattermost mounts POST /mattermost and GET /mattermost/join/{roomToken}.
// They are authenticated by the command token and the room token respectively,
// not by an API key.
//
// Wiring requirements: the per-IP rate limit (IntegrationOptions.RateLimit) is
// mandatory, since both routes are unauthenticated entry points; and the router
// must be the handler that runs BEFORE the SPA fallback, because web/spa.go
// treats /mattermost/ as a static alias and would otherwise swallow the join
// route (TestMattermostJoinNotServedBySPA).
func RegisterMattermost(rt *Router, o MattermostOptions) {
	if o.Tokens == nil || o.Grants == nil {
		panic("api: RegisterMattermost requires Tokens and Grants")
	}
	route := o.route(rt)
	route.Post("/mattermost", o.command)
	route.Get("/mattermost/join/{roomToken}", o.join)
}

func (o MattermostOptions) command(w http.ResponseWriter, r *http.Request) {
	cfg := o.Config().Mattermost
	if !cfg.Enabled || !cfg.Token.IsSet() {
		WriteError(w, r, protocol.CodeAPINotFound, "Not found.", nil)
		return
	}
	log := logging.FromContext(r.Context(), o.Logger)
	body, err := readRawBody(w, r, webhook.MattermostMaxBodyBytes)
	if err != nil {
		WriteErrorFrom(w, r, o.Logger, err)
		return
	}
	cmd, err := webhook.ParseMattermostBody(r.Header.Get("Content-Type"), body)
	if err != nil {
		WriteError(w, r, protocol.CodeAPIBadRequest, "Malformed slash command.", nil)
		return
	}
	if !cfg.Token.Equal(cmd.Token) {
		log.WarnContext(r.Context(), "mattermost request rejected", logging.ErrCode(protocol.CodeMattermostTokenInvalid))
		WriteError(w, r, protocol.CodeMattermostTokenInvalid, "Invalid token.", nil)
		return
	}
	if !cmd.CommandAllowed(cfg.Commands) {
		WriteError(w, r, protocol.CodeMattermostCommandUnknown, "Unknown command.", nil)
		return
	}
	id, err := webhook.NewMeetingID()
	if err != nil {
		WriteErrorFrom(w, r, o.Logger, err)
		return
	}
	text := ""
	if cfg.Secure {
		tok, _, err := o.Tokens.IssueMattermostRoomToken(id)
		if err != nil {
			WriteErrorFrom(w, r, o.Logger, err)
			return
		}
		link := publicLink(o.PublicURL(), "mattermost", "join", tok)
		if link == "" {
			log.ErrorContext(r.Context(), "mattermost: server.public_url is not usable")
			WriteError(w, r, protocol.CodeServerUnavailable, "Server URL is not configured.", nil)
			return
		}
		text = "[Join your secure private meeting](" + link + ")"
	} else {
		link := publicLink(o.PublicURL(), "join", id)
		if link == "" {
			log.ErrorContext(r.Context(), "mattermost: server.public_url is not usable")
			WriteError(w, r, protocol.CodeServerUnavailable, "Server URL is not configured.", nil)
			return
		}
		text = "[Join your private meeting](" + link + ")"
	}
	h := w.Header()
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	_ = json.NewEncoder(w).Encode(webhook.MattermostResponse{ResponseType: "in_channel", Text: text})
}

const unfurlPage = `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
	`<title>Aedes meeting</title>` +
	`<meta property="og:title" content="Aedes meeting">` +
	`<meta property="og:description" content="You have been invited to a private meeting.">` +
	`<meta name="robots" content="noindex"></head><body></body></html>`

func (o MattermostOptions) join(w http.ResponseWriter, r *http.Request) {
	if !o.Config().Mattermost.Enabled {
		WriteError(w, r, protocol.CodeAPIEndpointDisabled, "Mattermost integration is disabled.", nil)
		return
	}
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	if webhook.IsUnfurlBot(r.UserAgent()) {
		h.Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(unfurlPage))
		return
	}
	tok := chi.URLParam(r, "roomToken")
	if tok == "" || len(tok) > roomTokenMaxBytes {
		WriteError(w, r, protocol.CodeAPIBadRequest, "Invalid room token.", nil)
		return
	}
	roomID, err := o.Tokens.VerifyMattermostRoomToken(tok)
	if err != nil {
		code := auth.JWTErrorCode(err)
		logging.FromContext(r.Context(), o.Logger).WarnContext(r.Context(), "mattermost join rejected", logging.ErrCode(code))
		WriteError(w, r, code, "Invalid or expired room token.", nil)
		return
	}
	grant, err := o.Grants.Issue(roomID)
	if err != nil {
		WriteError(w, r, protocol.CodeServerBusy, "Try again shortly.", nil)
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name: JoinGrantCookie, Value: grant, Path: JoinGrantPath,
		MaxAge: int(JoinGrantTTL / time.Second), HttpOnly: true, Secure: true, SameSite: http.SameSiteLaxMode,
	})
	// Local path built by the server from a validated room id: no open redirect.
	h.Set("Location", "/join/"+url.PathEscape(roomID))
	w.WriteHeader(http.StatusFound)
}
