package protocol

import (
	"encoding/json"
	"strings"
)

// The GIF CDN allow-list: the one list of hosts that may serve the media of a GIF.
//
// It has three consumers, and they must agree, which is why the list lives here (protocol is
// imported by all of them; room may not import gif, and gif may not import protocol, so gif
// receives IsGIFMediaURL as a predicate from its caller):
//
//   - the GIF search proxy (internal/api/v1_gif.go) drops every upstream result whose media
//     URLs are not on it;
//   - the hub (room.chatGifAllowed) refuses a plaintext chat.relay of kind "gif" whose gifUrl is
//     not on it (02 section 5.8: gifUrl "must be from the proxied GIF CDN allow-list");
//   - the Content-Security-Policy img-src of cmd/server lists exactly these hosts (GIFMediaHosts);
//   - the frontend, which applies the same rule where the server cannot see it (a chat.msg on a
//     DataChannel, a sealed chat.relay after decryption): the list is emitted into the generated
//     contract as GIFMediaHosts (cmd/tsgen), so that it is never copied by hand.
//
// The hosts are the media-delivery hosts of KLIPY's documentation (network requirements):
// static.klipy.com, static1.klipy.com and static2.klipy.com. A host that KLIPY adds later is a
// one-line change in this file; the contract, the CSP and the hub follow.

// gifMediaHosts are the lower-case host names (no port, no wildcard) of the GIF CDN.
var gifMediaHosts = []string{"static.klipy.com", "static1.klipy.com", "static2.klipy.com"}

// GIFMediaHosts returns the hosts of the GIF CDN allow-list (a copy). The CSP source of a host
// is "https://" + host.
func GIFMediaHosts() []string { return append([]string(nil), gifMediaHosts...) }

// IsGIFMediaURL reports whether s is an https URL, without credentials and without an explicit
// port, whose host is exactly one of GIFMediaHosts (case-insensitive; a trailing dot, a
// sub-domain or a look-alike suffix does not match). Everything else, a data: URL included, is
// refused: the browsers of the whole room fetch the URL, so the allow-list is the only gate.
func IsGIFMediaURL(s string) bool {
	u, ok := parseWebURL(s, "https")
	if !ok || u.Port() != "" || !safeWebHost(u) {
		return false
	}
	host := strings.ToLower(u.Hostname())
	for _, h := range gifMediaHosts {
		if host == h {
			return true
		}
	}
	return false
}

// ChatBodyGIFAllowed is the hub's check of the GIF host of a chat.relay body: a plaintext body
// of kind "gif" passes only when its gifUrl is on the allow-list (IsGIFMediaURL); a body of any
// other kind carries no gifUrl (ChatBody.Validate refuses one) and passes; a Sealed body (#clavis)
// cannot be read by the server, so it passes and the receivers apply the rule after decrypting.
// A body that is not a JSON object does not pass.
func ChatBodyGIFAllowed(body Sealable) bool {
	if IsSealed(body) {
		return true
	}
	var b struct {
		Kind   ChatKind `json:"kind"`
		GifURL string   `json:"gifUrl"`
	}
	if json.Unmarshal(body, &b) != nil {
		return false
	}
	return b.Kind != ChatKindGif || IsGIFMediaURL(b.GifURL)
}
