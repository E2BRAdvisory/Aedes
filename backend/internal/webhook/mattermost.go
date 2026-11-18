package webhook

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"mime"
	"net/url"
	"strings"
	"unicode/utf8"
)

const (
	// MattermostMaxBodyBytes caps the body of a slash command request.
	MattermostMaxBodyBytes int64 = 64 << 10
	mattermostFieldMax           = 4096
)

// ErrMattermostBody reports an undecodable command body.
var ErrMattermostBody = errors.New("mattermost: malformed command body")

// MattermostCommand is the subset of the slash command payload Aedes reads
// (JSON and form bodies carry the same field names).
type MattermostCommand struct {
	Token    string `json:"token"`
	Command  string `json:"command"`
	Text     string `json:"text"`
	UserName string `json:"user_name"`
}

// MattermostResponse is the JSON answer of the slash command.
type MattermostResponse struct {
	ResponseType string `json:"response_type"`
	Text         string `json:"text"`
}

// ParseMattermostBody decodes the raw body according to contentType (JSON or
// form-encoded). The body is read once by the caller and reused here.
func ParseMattermostBody(contentType string, body []byte) (MattermostCommand, error) {
	var c MattermostCommand
	mt, _, _ := mime.ParseMediaType(contentType)
	switch mt {
	case "application/json":
		if err := json.Unmarshal(body, &c); err != nil {
			return MattermostCommand{}, ErrMattermostBody
		}
	case "application/x-www-form-urlencoded", "":
		vals, err := url.ParseQuery(string(body))
		if err != nil {
			return MattermostCommand{}, ErrMattermostBody
		}
		c = MattermostCommand{Token: vals.Get("token"), Command: vals.Get("command"), Text: vals.Get("text"), UserName: vals.Get("user_name")}
	default:
		return MattermostCommand{}, ErrMattermostBody
	}
	for _, f := range []string{c.Token, c.Command, c.Text, c.UserName} {
		if len(f) > mattermostFieldMax || !utf8.ValidString(f) {
			return MattermostCommand{}, ErrMattermostBody
		}
	}
	return c, nil
}

// CommandName returns the lowercase command name without the slash: the
// `command` field, or, when empty, the first word of `text`.
func (c MattermostCommand) CommandName() string {
	name := strings.TrimSpace(c.Command)
	if name == "" {
		if f := strings.Fields(c.Text); len(f) > 0 {
			name = f[0]
		}
	}
	return strings.ToLower(strings.TrimPrefix(name, "/"))
}

// CommandAllowed reports whether the command is /aedes, the /p2p alias or one
// of the configured names.
func (c MattermostCommand) CommandAllowed(configured []string) bool {
	name := c.CommandName()
	if name == "" {
		return false
	}
	if name == "aedes" || name == "p2p" {
		return true
	}
	for _, n := range configured {
		if strings.EqualFold(strings.TrimPrefix(n, "/"), name) {
			return true
		}
	}
	return false
}

// NewMeetingID returns a random UUIDv4, the room id of a meeting created by a
// slash command. The user's text is never used as a room id.
func NewMeetingID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:], nil
}

// IsUnfurlBot reports whether the User-Agent is a link-preview fetcher, which
// must neither consume nor receive room access.
func IsUnfurlBot(userAgent string) bool {
	ua := strings.ToLower(userAgent)
	for _, m := range []string{"mattermost-bot", "slackbot", "slack-imgproxy", "twitterbot", "facebookexternalhit", "discordbot", "linkedinbot", "whatsapp", "telegrambot"} {
		if strings.Contains(ua, m) {
			return true
		}
	}
	return false
}
