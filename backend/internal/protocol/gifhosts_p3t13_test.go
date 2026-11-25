package protocol

import (
	"encoding/json"
	"strings"
	"testing"
)

// P3-T13: the GIF CDN allow-list. Names carry the Gif prefix.

func TestGifMediaHostsIsACopyOfLowerCaseHosts(t *testing.T) {
	hosts := GIFMediaHosts()
	if len(hosts) == 0 {
		t.Fatal("the allow-list is empty")
	}
	for _, h := range hosts {
		if h != strings.ToLower(h) || strings.ContainsAny(h, "*:/@ ") || strings.HasPrefix(h, ".") || strings.HasSuffix(h, ".") {
			t.Errorf("host %q must be a bare lower-case host name (it becomes a CSP source)", h)
		}
	}
	hosts[0] = "evil.example"
	if GIFMediaHosts()[0] == "evil.example" {
		t.Fatal("GIFMediaHosts returns the list itself: a caller could widen the allow-list")
	}
}

// The three media-delivery hosts of KLIPY's documentation, and no other.
func TestGifMediaHostsAreKlipysMediaHosts(t *testing.T) {
	want := []string{"static.klipy.com", "static1.klipy.com", "static2.klipy.com"}
	got := GIFMediaHosts()
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("GIFMediaHosts = %v, want %v", got, want)
	}
	for _, h := range want {
		if !IsGIFMediaURL("https://" + h + "/ii/a/b.gif") {
			t.Errorf("%s is refused", h)
		}
	}
	for _, h := range []string{"static3.klipy.com", "klipy.com", "api.klipy.com", "www.klipy.com", "static.klipy.com.evil.example"} {
		if IsGIFMediaURL("https://" + h + "/ii/a/b.gif") {
			t.Errorf("%s is accepted", h)
		}
	}
}

func TestGifIsGIFMediaURL(t *testing.T) {
	h := GIFMediaHosts()[0]
	for _, tc := range []struct {
		url  string
		want bool
	}{
		{"https://" + h + "/ii/a/b.gif", true},
		{"https://" + h + "/ii/a/b.mp4?x=1#f", true},
		{"https://" + strings.ToUpper(h) + "/b.gif", true},
		{"https://" + h + ":443/b.gif", false}, // an explicit port is not what the CSP source matches
		{"https://" + h + ":8443/b.gif", false},
		{"http://" + h + "/b.gif", false},
		{"//" + h + "/b.gif", false},
		{"ftp://" + h + "/b.gif", false},
		{"data:image/gif;base64,R0lGODlhAQABAAAAACw=", false},
		{"javascript:alert(1)", false},
		{"https://" + h + "./b.gif", false},
		{"https://a." + h + "/b.gif", false},
		{"https://" + h + ".evil.example/b.gif", false},
		{"https://evil-" + h + "/b.gif", false},
		{"https://evil.example/" + h, false},
		{"https://evil.example/?u=https://" + h + "/", false},
		{"https://" + h + "@evil.example/b.gif", false},
		{"https://user:pw@" + h + "/b.gif", false},
		{"https://" + h + "\\@evil.example/b.gif", false},
		{"https://" + h + "/b\x00.gif", false},
		{"https://127.0.0.1/b.gif", false},
		{"", false},
		{"https://", false},
		{"https://" + h + "/" + strings.Repeat("a", URLMaxLen), false}, // over the URL length limit
	} {
		if got := IsGIFMediaURL(tc.url); got != tc.want {
			t.Errorf("IsGIFMediaURL(%.80q) = %v, want %v", tc.url, got, tc.want)
		}
	}
}

func TestGifChatBodyGIFAllowed(t *testing.T) {
	h := GIFMediaHosts()[0]
	body := func(kind ChatKind, u string) Sealable {
		b, err := json.Marshal(ChatBody{MsgID: "01893333-0000-7000-8000-00000000abcd", Text: "x", Kind: kind, GifURL: u})
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	sealed := Sealable(`{"enc":"A256GCM","iv":"AAAAAAAAAAAAAAAA","ct":"c2VhbGVkLWJvZHk","kid":"0a1b2c3d"}`)
	for _, tc := range []struct {
		name string
		body Sealable
		want bool
	}{
		{"gif on the allow-list", body(ChatKindGif, "https://"+h+"/g.gif"), true},
		{"gif elsewhere", body(ChatKindGif, "https://evil.example/g.gif"), false},
		{"gif without a URL", body(ChatKindGif, ""), false},
		{"text", body(ChatKindText, ""), true},
		{"file_ref", body(ChatKindFileRef, ""), true},
		{"sealed", sealed, true},
		{"not an object", Sealable(`"gif"`), false},
		{"not JSON", Sealable(`{`), false},
		{"empty", nil, false},
		// the kind is compared as written: a body that says "GIF" is not a gif body, and
		// ChatBody.Validate has refused it long before the hub sees it.
		{"unknown kind", Sealable(`{"kind":"GIF","gifUrl":"https://evil.example/g.gif"}`), true},
	} {
		if got := ChatBodyGIFAllowed(tc.body); got != tc.want {
			t.Errorf("%s: ChatBodyGIFAllowed = %v, want %v", tc.name, got, tc.want)
		}
	}
}
