package main

import (
	"io"
	"net/http"
	"strings"
	"testing"
)

// The widget of an embedding site reads GET /brand and POST /isWidgetRoomActive from the Aedes origin:
// run() wires http.embed.origins into the CORS chain (main.go) and into /brand.
func TestMainWiringWidgetPagesCORS(t *testing.T) {
	const embed, other = "https://site.example", "https://other.example"
	ts := startServer(t, "http:\n  embed:\n    origins: [\"https://Site.example/\"]\n  cors:\n    origins: [\""+other+"\"]\nbrand:\n  widget:\n    room_id: support\n", hooks{})
	type reply struct {
		status int
		header http.Header
		body   string
	}
	do := func(method, path, body string, hdr map[string]string) reply {
		t.Helper()
		req, err := http.NewRequest(method, ts.base+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		for k, v := range hdr {
			req.Header.Set(k, v)
		}
		resp, err := ts.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(resp.Body)
		if cerr := resp.Body.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			t.Fatal(err)
		}
		return reply{resp.StatusCode, resp.Header, string(raw)}
	}
	acao := func(r reply) string { return r.header.Get("Access-Control-Allow-Origin") }

	resp := do(http.MethodOptions, "/isWidgetRoomActive", "", map[string]string{
		"Origin": embed, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type"})
	if resp.status != http.StatusNoContent || acao(resp) != embed ||
		resp.header.Get("Access-Control-Allow-Methods") != "POST, OPTIONS" || resp.header.Get("Access-Control-Allow-Headers") != "Content-Type" {
		t.Fatalf("preflight: %d %v", resp.status, resp.header)
	}
	resp = do(http.MethodPost, "/isWidgetRoomActive", `{"roomId":"support"}`, map[string]string{"Origin": embed, "Content-Type": "application/json"})
	if resp.status != 200 || acao(resp) != embed || !strings.Contains(resp.body, `"message":false`) {
		t.Fatalf("POST: %d %v %s", resp.status, resp.header, resp.body)
	}
	resp = do(http.MethodGet, "/brand", "", map[string]string{"Origin": embed})
	if resp.status != 200 || acao(resp) != embed || !strings.Contains(resp.body, `"embedOrigins":["https://site.example"]`) {
		t.Fatalf("GET /brand: %d %v %s", resp.status, resp.header, resp.body)
	}
	// cors.origins is not an embed origin, an unlisted origin gets nothing, and /buttons is not a widget page.
	for _, c := range []struct{ path, origin string }{{"/brand", other}, {"/brand", "https://evil.example"}, {"/buttons", embed}} {
		if r := do(http.MethodGet, c.path, "", map[string]string{"Origin": c.origin}); acao(r) != "" {
			t.Errorf("%s from %s: ACAO %q", c.path, c.origin, acao(r))
		}
	}
}
