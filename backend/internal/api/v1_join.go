package api

import (
	"bufio"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"unicode"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

var durationPattern = regexp.MustCompile(`^(unlimited|[0-9]{2}:[0-5][0-9]:[0-5][0-9])$`)

// JoinRequest is schema JoinRequest of [04]. Avatar is false or an https URL.
type JoinRequest struct {
	Room             string          `json:"room,omitempty"`
	Name             string          `json:"name,omitempty"`
	Avatar           json.RawMessage `json:"avatar,omitempty"`
	Audio            bool            `json:"audio,omitempty"`
	Video            bool            `json:"video,omitempty"`
	Screen           bool            `json:"screen,omitempty"`
	Chat             bool            `json:"chat,omitempty"`
	Hide             bool            `json:"hide,omitempty"`
	Notify           bool            `json:"notify,omitempty"`
	Duration         string          `json:"duration,omitempty"`
	NoiseSuppression *bool           `json:"noiseSuppression,omitempty"`
	Token            *PeerTokenSpec  `json:"token,omitempty"`
}

// JoinResponse is schema JoinResponse of [04].
type JoinResponse struct {
	Join string `json:"join"`
}

// joinNameMax is maxLength of JoinRequest.name in [04]; the display name the
// room accepts is shorter, so a longer valid name is cut, not refused.
const joinNameMax = 254

// truncateDisplayName cuts s to protocol.DisplayNameMaxLen code points without
// leaving a combining mark orphaned (same rule as auth's truncateName).
func truncateDisplayName(s string) string {
	rs := []rune(s)
	if len(rs) <= protocol.DisplayNameMaxLen {
		return s
	}
	n := protocol.DisplayNameMaxLen
	for n > 0 && unicode.IsMark(rs[n]) {
		n--
	}
	if n == 0 {
		n = protocol.DisplayNameMaxLen
	}
	return strings.TrimSpace(string(rs[:n]))
}

// emptyBody reports whether the request has no body at all, also when its
// length is unknown (chunked). It consumes at most one byte, which is put back.
func emptyBody(r *http.Request) bool {
	if r.Body == nil || r.Body == http.NoBody || r.ContentLength == 0 {
		return true
	}
	br := bufio.NewReader(r.Body)
	if _, err := br.Peek(1); errors.Is(err, io.EOF) {
		return true
	}
	r.Body = struct {
		io.Reader
		io.Closer
	}{br, r.Body}
	return false
}

func b2s(b bool) string {
	if b {
		return "true"
	}
	return "false"
}

// randomGuestName is `User-NNNNNN` ([04] JoinRequest.name).
func randomGuestName() (string, error) {
	n, err := rand.Int(rand.Reader, big.NewInt(1_000_000))
	if err != nil {
		return "", err
	}
	s := n.String()
	return "User-" + strings.Repeat("0", 6-len(s)) + s, nil
}

// join serves createJoinUrl. The query keeps the order of [04] and every value
// is escaped. [04] requires the peer token to travel in the `token` query
// parameter of the URL (the SPA reads it from there): this is the one place a
// secret goes into a URL, and the access log redaction must scrub `token`.
// The minted token is bound to the room of the URL.
func (l *legacyAPI) join(w http.ResponseWriter, r *http.Request) {
	var req JoinRequest
	if !emptyBody(r) { // the body is optional
		if err := DecodeJSON(w, r, &req, 0); err != nil {
			WriteErrorFrom(w, r, l.log, err)
			return
		}
	}
	base, ok := l.baseURL(w, r)
	if !ok {
		return
	}
	roomID := strings.ReplaceAll(strings.TrimSpace(req.Room), " ", "-")
	if req.Room == "" {
		var err error
		if roomID, err = newRoomID(); err != nil {
			WriteError(w, r, protocol.CodeInternal, "", nil)
			return
		}
	}
	if !protocol.IsMainRoomID(roomID) {
		WriteError(w, r, protocol.CodeRoomInvalidID, "The room id is not valid.", map[string]any{"field": "room"})
		return
	}
	name := req.Name
	if name == "" {
		var err error
		if name, err = randomGuestName(); err != nil {
			WriteError(w, r, protocol.CodeInternal, "", nil)
			return
		}
	}
	name, err := protocol.NormalizeText(name, protocol.TextOpts{Min: 1, Max: joinNameMax})
	if err != nil {
		invalidField(w, r, "name", "name must be 1 to 254 characters of plain text.")
		return
	}
	name = truncateDisplayName(name)
	avatar := "false"
	if len(req.Avatar) > 0 && string(req.Avatar) != "null" {
		var s string
		var b bool
		switch {
		case json.Unmarshal(req.Avatar, &b) == nil && !b:
		case json.Unmarshal(req.Avatar, &s) == nil && strings.HasPrefix(s, "https://") && protocol.IsSafeImageSrc(s):
			avatar = s
		default:
			invalidField(w, r, "avatar", "avatar must be false or a public https image URL.")
			return
		}
	}
	duration := req.Duration
	if duration == "" {
		duration = "unlimited"
	}
	if !durationPattern.MatchString(duration) {
		invalidField(w, r, "duration", "duration must be unlimited or HH:MM:SS.")
		return
	}
	var tok string
	if req.Token != nil {
		if tok, ok = l.issueToken(w, r, *req.Token, []string{roomID}); !ok {
			return
		}
	}
	pairs := [][2]string{
		{"room", roomID}, {"name", name}, {"avatar", avatar},
		{"audio", b2s(req.Audio)}, {"video", b2s(req.Video)}, {"screen", b2s(req.Screen)},
		{"chat", b2s(req.Chat)}, {"hide", b2s(req.Hide)}, {"notify", b2s(req.Notify)},
		{"duration", duration},
	}
	if req.NoiseSuppression != nil {
		pairs = append(pairs, [2]string{"noiseSuppression", b2s(*req.NoiseSuppression)})
	}
	if tok != "" {
		pairs = append(pairs, [2]string{"token", tok})
	}
	var q strings.Builder
	for i, p := range pairs {
		if i > 0 {
			q.WriteByte('&')
		}
		q.WriteString(p[0] + "=" + url.QueryEscape(p[1]))
	}
	writeJSON(w, r, JoinResponse{Join: base + "/join?" + q.String()})
}
