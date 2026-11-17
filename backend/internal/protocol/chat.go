package protocol

// Payloads of the chat.* namespace (02 section 5.8). The primary chat transport
// is the reliable-collab DataChannel; the server only sees the relay fallback
// (chat.relay) and the floating reactions (chat.room_emoji).

// Limits of the chat payloads.
const (
	// ChatRelayBodyMaxBytes bounds ChatRelay.Body as transmitted (plaintext JSON or Sealed wrapper).
	ChatRelayBodyMaxBytes = 16 << 10
	// ChatRecipientsMax bounds ChatRelay.Recipients.
	ChatRecipientsMax = 64
	// ChatTextMaxLen is the length of a chat text, in code points: ChatBody.Text
	// (relay), DCChatMsg.Text and DCChatEdit.Text (DataChannel), Limits.ChatMaxChars.
	// 02 section 5.8 and section 7.2.1 state the same 4000.
	ChatTextMaxLen = 4000
	// ChatEmojiMaxLen is the length of an emoji, in code points: ChatRoomEmoji.Emoji
	// (02 section 5.8) and DCChatReaction.Emoji (02 section 7.2.1), both 1..16.
	ChatEmojiMaxLen = 16
	// ChatShortcodesMaxLen is the length of ChatRoomEmoji.Shortcodes, in code points.
	ChatShortcodesMaxLen = 64
)

// ChatKind is the kind of a chat message.
type ChatKind string

// Chat kinds.
const (
	ChatKindText    ChatKind = "text"
	ChatKindGif     ChatKind = "gif"
	ChatKindFileRef ChatKind = "file_ref"
	ChatKindAI      ChatKind = "ai"
)

// Valid reports whether k is a known chat kind.
func (k ChatKind) Valid() bool {
	return k == ChatKindText || k == ChatKindGif || k == ChatKindFileRef || k == ChatKindAI
}

// chatBodyKeys are the members a plaintext ChatBody must carry: every member of
// 02 section 5.8 that is not marked optional there.
var chatBodyKeys = []string{"msgId", "text", "kind", "private"}

// ChatBody is one chat message. It travels sealed (Sealed) when #clavis is
// active, so the server can validate it only as ChatRelay.Body when it is plaintext.
type ChatBody struct {
	MsgID   string   `json:"msgId"` // UUIDv7, the same id the DC copy would carry
	Text    string   `json:"text"`  // 1..4000 code points, markdown source
	Kind    ChatKind `json:"kind"`  // "text" | "gif" | "file_ref" | "ai"
	Private bool     `json:"private"`
	ReplyTo string   `json:"replyTo,omitempty"` // msgId
	GifURL  string   `json:"gifUrl,omitempty"`  // only kind=gif; must be from the proxied GIF CDN allow-list
}

// Validate checks a plaintext body: msgId and replyTo UUIDv7, the text (1..4000
// code points, NFC, multi-line allowed, controls and bidi overrides stripped), the
// kind, and gifUrl, which is required for kind "gif", forbidden otherwise, and
// must be an https URL on a public host. Membership of the host in the GIF CDN
// allow-list is configuration and is checked by the hub, not here.
// When the body is sealed none of this applies: the server checks only the Sealed
// wrapper (see ChatRelay.Validate), and receivers apply this method after decrypting.
func (b *ChatBody) Validate(v *Validator) error {
	if err := v.UUIDv7("msgId", b.MsgID); err != nil {
		return err
	}
	var err error
	if b.Text, err = v.Text("text", b.Text, TextOpts{Min: 1, Max: ChatTextMaxLen, Multiline: true}); err != nil {
		return err
	}
	if !b.Kind.Valid() {
		return v.Fail("kind", "value not allowed")
	}
	if err := validateOptUUIDv7(v, "replyTo", b.ReplyTo); err != nil {
		return err
	}
	switch {
	case b.Kind == ChatKindGif && b.GifURL == "":
		return v.Fail("gifUrl", "gifUrl required for kind gif")
	case b.Kind != ChatKindGif && b.GifURL != "":
		return v.Fail("gifUrl", "gifUrl only allowed for kind gif")
	case b.GifURL != "":
		if u, ok := parseWebURL(b.GifURL, "https"); !ok || !safeWebHost(u) {
			return v.Fail("gifUrl", "must be an https URL")
		}
	}
	return nil
}

// ChatRelay is the DataChannel fallback (C to C, req, auth member). With
// targetPeerId it is a private message delivered only to that peer; without it, it
// goes to the members listed in Recipients.
type ChatRelay struct {
	// Body is a ChatBody or, with #clavis, a Sealed wrapper of one; at most 16 KiB as
	// transmitted. In plaintext the hub validates every ChatBody rule (ids, text length
	// and normalisation, kind, gifUrl) and relays the re-encoded struct. Sealed, it
	// validates only the envelope of the wrapper (algorithm, 12-byte IV, ciphertext
	// shape and size, kid) and relays it verbatim; the text and gifUrl rules are then
	// applied by receivers after decrypting.
	Body Sealable `json:"body" tstype:"Sealable<ChatBody>"`
	// Recipients is the broadcast fallback subset. It is structural, so it stays
	// plaintext and is validated in both cases: up to 64 UUIDv7 peer ids.
	Recipients []string `json:"recipients,omitempty"`
}

// Validate checks the body as a Sealable field of at most 16 KiB: protocol.too_large
// above that. Plaintext: decoded as ChatBody, validated with its rules, and
// replaced by its canonical re-encoding (unknown keys dropped, text normalised).
// Sealed (#clavis): only the wrapper shape is checked (algorithm, 12-byte IV,
// ciphertext, kid), the content cannot be read, and the raw value is relayed
// verbatim. Recipients: up to 64 UUIDv7 peer ids; membership is the hub's job.
func (c *ChatRelay) Validate(v *Validator) error {
	if err := sealableBody(v, "body", &c.Body, ChatRelayBodyMaxBytes, chatBodyKeys, (*ChatBody).Validate); err != nil {
		return err
	}
	if err := v.Count("recipients", len(c.Recipients), 0, ChatRecipientsMax); err != nil {
		return err
	}
	for i, id := range c.Recipients {
		if err := v.At("recipients").AtIndex(i).UUIDv7("", id); err != nil {
			return err
		}
	}
	return nil
}

// EmojiPresentationSelector is U+FE0F (VARIATION SELECTOR-16). A code point
// followed by it is an emoji presentation sequence, so it counts as an emoji
// whatever the code point is.
const EmojiPresentationSelector rune = 0xFE0F

// EmojiRanges is the table of code point ranges (inclusive, ascending, disjoint)
// that count as emoji in ChatRoomEmoji.Emoji: the Emoji=Yes code points of Latin-1
// and of the symbol blocks that a picker offers, the dingbat and miscellaneous
// symbol blocks, the supplementary pictograph blocks (which include the regional
// indicators and the skin-tone modifiers), and the combining keycap U+20E3. It is
// an approximation of Emoji=Yes, not the Unicode table. The TypeScript validator
// must be generated from this data, not rewritten by hand. Treat it as read-only.
var EmojiRanges = [][2]rune{
	{0x00A9, 0x00A9}, {0x00AE, 0x00AE},
	{0x203C, 0x203C}, {0x2049, 0x2049},
	{0x20E3, 0x20E3},
	{0x2122, 0x2122}, {0x2139, 0x2139},
	{0x2194, 0x2199}, {0x21A9, 0x21AA},
	{0x231A, 0x231B}, {0x23E9, 0x23F3}, {0x23F8, 0x23FA},
	{0x24C2, 0x24C2},
	{0x25AA, 0x25AB}, {0x25B6, 0x25B6}, {0x25C0, 0x25C0}, {0x25FB, 0x25FE},
	{0x2600, 0x27BF},
	{0x2934, 0x2935}, {0x2B05, 0x2B07}, {0x2B1B, 0x2B1C}, {0x2B50, 0x2B50}, {0x2B55, 0x2B55},
	{0x3030, 0x3030}, {0x303D, 0x303D}, {0x3297, 0x3297}, {0x3299, 0x3299},
	{0x1F000, 0x1FAFF},
}

// containsEmoji reports whether s holds at least one emoji code point: one that
// falls in EmojiRanges, or any code point followed by EmojiPresentationSelector.
func containsEmoji(s string) bool {
	prev := rune(-1)
	for _, r := range s {
		if r == EmojiPresentationSelector && prev >= 0 {
			return true
		}
		prev = r
		for _, rg := range EmojiRanges {
			if r >= rg[0] && r <= rg[1] {
				return true
			}
		}
	}
	return false
}

// ChatRoomEmoji is a floating room reaction (C to S evt, pushed S to all).
type ChatRoomEmoji struct {
	Emoji      string `json:"emoji"`                // 1..16 code points, must contain at least one emoji code point
	Shortcodes string `json:"shortcodes,omitempty"` // up to 64, e.g. ":tada:"
}

// Validate normalises both strings (single line; this strips U+200D, so a
// zero-width-joiner sequence arrives as its component emoji: 02 section 2.7 has no
// exception for it), requires 1..16 code points with at least one emoji (see
// EmojiRanges and EmojiPresentationSelector) in Emoji, and at most 64 code points in Shortcodes.
func (e *ChatRoomEmoji) Validate(v *Validator) error {
	var err error
	if e.Emoji, err = v.Text("emoji", e.Emoji, TextOpts{Min: 1, Max: ChatEmojiMaxLen}); err != nil {
		return err
	}
	if !containsEmoji(e.Emoji) {
		return v.Fail("emoji", "must contain an emoji")
	}
	e.Shortcodes, err = v.Text("shortcodes", e.Shortcodes, TextOpts{Max: ChatShortcodesMaxLen})
	return err
}
