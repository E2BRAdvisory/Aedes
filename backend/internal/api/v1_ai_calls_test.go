package api

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"strings"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// ---- POST /test ---------------------------------------------------------------------------------------

func TestAIEndpointsTestProbe(t *testing.T) {
	const path = "/api/v1/ai/test"
	t.Run("models probe of the default provider", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		r := e.postJSON(path, e.token(), `{"probe":"models"}`)
		if r.Status != http.StatusOK {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		b := r.json(t)
		if b["ok"] != true || b["models_source"] != "static" || b["model_count"] != float64(2) || b["models_latency_ms"] == nil ||
			b["chat_latency_ms"] != nil || b["error"] != nil || b["latency_ms"] == nil {
			t.Errorf("body = %s", r.Body)
		}
		if w, ok := b["warnings"].([]any); !ok || len(w) != 0 {
			t.Errorf("warnings must be an empty array: %s", r.Body)
		}
		if ms := b["models"].([]any); len(ms) != 2 || ms[0] != "m1" {
			t.Errorf("models = %v", ms)
		}
		if e.srv.Count(aitest.Chat) != 0 {
			t.Error("a models probe sent a completion")
		}
	})
	t.Run("the probe is required", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		for _, body := range []string{`{}`, `{"probe":""}`, `{"provider":"local"}`} {
			r := e.postJSON(path, e.token(), body)
			if r.Status != http.StatusBadRequest || r.code(t) != "api.bad_request" || r.json(t)["details"].(map[string]any)["field"] != "probe" {
				t.Errorf("%s: %d %s, want 400 api.bad_request on probe", body, r.Status, r.Body)
			}
		}
		if e.srv.Count(aitest.Models)+e.srv.Count(aitest.Chat) != 0 {
			t.Error("a refused request reached the upstream")
		}
	})
	t.Run("the models probe goes out to the upstream whatever the list or the cache says", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		tok := e.token()
		// static list: the answer is the static list, the call is real
		if r := e.postJSON(path, tok, `{"provider":"local","probe":"models"}`); r.Status != 200 || r.json(t)["models_source"] != "static" || r.json(t)["ok"] != true {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		if n := e.srv.Count(aitest.Models); n != 1 {
			t.Errorf("a probe of a provider with a static list made %d GET /models, want 1", n)
		}
		// warm cache: a real call each time
		if r := e.get("/api/v1/ai/providers/cloud/models", tok); r.Status != 200 { // fills the cache of the provider
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		before := e.srv.Count(aitest.Models)
		for range 2 {
			if r := e.postJSON(path, tok, `{"provider":"cloud","probe":"models"}`); r.Status != 200 || r.json(t)["ok"] != true {
				t.Fatalf("%d %s", r.Status, r.Body)
			}
		}
		if n := e.srv.Count(aitest.Models) - before; n < 2 {
			t.Errorf("two probes made %d upstream calls, want at least 2 (one real call each)", n)
		}
		// and a dead upstream shows up even though the list is static
		e.srv.Script(aitest.Models, aitest.JSONError(401, "no"))
		r := e.postJSON(path, tok, `{"provider":"local","probe":"models"}`)
		if er, _ := r.json(t)["error"].(map[string]any); r.Status != 200 || r.json(t)["ok"] != false || er["code"] != "ai.upstream_unauthorized" {
			t.Errorf("static list, failing upstream: %d %s, want ok:false", r.Status, r.Body)
		}
	})
	t.Run("chat probe sends one fixed 1-token message", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		r := e.postJSON(path, e.token(), `{"provider":"cloud","probe":"chat"}`)
		if r.Status != http.StatusOK || r.json(t)["ok"] != true || r.json(t)["chat_latency_ms"] == nil || r.json(t)["models_latency_ms"] == nil {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		up := e.srv.Requests(aitest.Chat)
		if len(up) != 1 {
			t.Fatalf("%d completions", len(up))
		}
		body := up[0].JSON()
		msgs := body["messages"].([]any)
		if len(msgs) != 1 || msgs[0].(map[string]any)["content"] != "ping" || msgs[0].(map[string]any)["role"] != "user" ||
			body["stream"] == true || body["max_tokens"] != float64(1) && body["max_completion_tokens"] != float64(1) {
			t.Errorf("probe body = %s", up[0].Body)
		}
	})
	t.Run("a failing upstream is a 200 with ok:false", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		e.srv.Script(aitest.Models, aitest.JSONError(401, "bad key "+ai11ServerKey))
		r := e.postJSON(path, e.token(), `{"provider":"cloud","probe":"models"}`)
		if r.Status != http.StatusOK {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		b := r.json(t)
		er, _ := b["error"].(map[string]any)
		if b["ok"] != false || er["code"] != "ai.upstream_unauthorized" || er["requestId"] == "" || er["details"].(map[string]any)["upstream_status"] != float64(401) {
			t.Errorf("body = %s", r.Body)
		}
		if b["model_count"] != float64(0) || len(b["models"].([]any)) != 0 {
			t.Errorf("a failed probe lists no models: %s", r.Body)
		}
		if strings.Contains(r.Body, ai11ServerKey) || strings.Contains(e.log.String(), ai11ServerKey) {
			t.Errorf("the key leaked:\n%s\n%s", r.Body, e.log)
		}
	})
	t.Run("a failing chat probe keeps the models it found", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		e.srv.Script(aitest.Chat, aitest.JSONError(422, "no such model"))
		r := e.postJSON(path, e.token(), `{"provider":"local","probe":"chat"}`)
		b := r.json(t)
		er, _ := b["error"].(map[string]any)
		if r.Status != 200 || b["ok"] != false || er["code"] != "ai.upstream_rejected" || b["model_count"] != float64(2) || b["chat_latency_ms"] == nil {
			t.Errorf("%d %s", r.Status, r.Body)
		}
	})
	t.Run("policy failures are real statuses", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		for name, c := range map[string]struct {
			body string
			hdr  []string
			code string
			st   int
		}{
			"unknown provider":                       {`{"provider":"nope","probe":"models"}`, nil, "ai.provider_unknown", 404},
			"bad probe":                              {`{"probe":"everything"}`, nil, "api.validation_failed", 422},
			"unknown field":                          {`{"probe":"models","extra":1}`, nil, "api.bad_request", 400},
			"server provider with a custom endpoint": {`{"provider":"cloud","probe":"models"}`, ai11BYOK(e), "api.validation_failed", 422},
		} {
			r := e.postJSON(path, e.token(), c.body, c.hdr...)
			if r.Status != c.st || r.code(t) != c.code {
				t.Errorf("%s: %d %s, want %d %s", name, r.Status, r.Body, c.st, c.code)
			}
		}
		if r := e.do(http.MethodPost, path, e.token(), "text/plain", `{}`); r.Status != 400 || r.code(t) != "api.bad_request" {
			t.Errorf("wrong content type: %d %s, want 400 (no JSON route of [04] lists a 415)", r.Status, r.Body)
		}
		big := `{"probe":"models","provider":"` + strings.Repeat("a", aiJSONBodyMax) + `"}`
		if r := e.postJSON(path, e.token(), big); r.Status != 422 || r.code(t) != "api.validation_failed" {
			t.Errorf("body over the limit: %d %s, want 422 ([04] lists no 413 for /test)", r.Status, ai11Clip(r.Body))
		}
	})
	t.Run("custom endpoint: models, then a chat probe with the first model", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		r := e.postJSON(path, e.token(), `{"probe":"chat"}`, ai11BYOK(e)...)
		b := r.json(t)
		if r.Status != 200 || b["ok"] != true || b["models_source"] != "upstream" || b["model_count"] != float64(2) {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		up := e.srv.Requests(aitest.Chat)
		if len(up) != 1 || up[0].JSON()["model"] != "up-1" || up[0].Header.Get("Authorization") != "Bearer "+ai11BYOKKey {
			t.Errorf("chat probe = %+v", up)
		}
		if strings.Contains(r.Body, ai11BYOKKey) || strings.Contains(e.log.String(), ai11BYOKKey) {
			t.Error("the key leaked")
		}
	})
	t.Run("custom endpoint with model probing off needs a model for the chat probe", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.BYOK.ModelsProbe = new(false) }}})
		if r := e.postJSON(path, e.token(), `{"probe":"models"}`, ai11BYOK(e)...); r.Status != 503 || r.code(t) != "ai.capability_disabled" {
			t.Errorf("models probe: %d %s", r.Status, r.Body)
		}
		if r := e.postJSON(path, e.token(), `{"probe":"chat"}`, ai11BYOK(e)...); r.Status != 422 {
			t.Errorf("chat probe without a model: %d %s", r.Status, r.Body)
		}
		r := e.postJSON(path, e.token(), `{"probe":"chat","model":"mine"}`, ai11BYOK(e)...)
		if r.Status != 200 || r.json(t)["ok"] != true || r.json(t)["models_latency_ms"] != nil || e.srv.Count(aitest.Models) != 0 {
			t.Errorf("chat probe with a model: %d %s (models calls %d)", r.Status, r.Body, e.srv.Count(aitest.Models))
		}
	})
	t.Run("a private address is refused by the policy and never dialled", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.BYOK.DenyPrivateNetworks = nil }}})
		r := e.postJSON(path, e.token(), `{"probe":"models"}`, ai11BYOK(e)...)
		if r.Status != http.StatusBadRequest || r.code(t) != "ai.byok_url_rejected" {
			t.Errorf("%d %s, want 400 ai.byok_url_rejected", r.Status, r.Body)
		}
		if e.srv.Count(aitest.Models) != 0 {
			t.Error("the private address was contacted")
		}
	})
	t.Run("the test bucket: 3rd probe of a burst of 2", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.RateLimits.Test = config.Bucket{Rate: 1, Burst: 2} }}})
		tok := e.token()
		for i := range 2 {
			if r := e.postJSON(path, tok, `{"probe":"models"}`); r.Status != 200 {
				t.Fatalf("probe %d: %d %s", i, r.Status, r.Body)
			}
		}
		r := e.postJSON(path, tok, `{"probe":"models"}`)
		if r.Status != 429 || r.code(t) != "rate.limited" || r.Header.Get("Retry-After") == "" || r.json(t)["details"].(map[string]any)["scope"] != "test" {
			t.Errorf("%d %v %s", r.Status, r.Header, r.Body)
		}
	})
}

// ---- POST /translate ----------------------------------------------------------------------------------

func TestAIEndpointsTranslate(t *testing.T) {
	const path = "/api/v1/ai/translate"
	t.Run("translates with the server's prompt and the capability's provider", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		r := e.postJSON(path, e.token(), `{"text":"Can we move the demo to Thursday?","targetLanguage":"it"}`)
		if r.Status != http.StatusOK {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		b := r.json(t)
		if b["text"] != "The model answers." || b["targetLanguage"] != "it" || b["provider"] != "cloud" || b["model"] != "c1" {
			t.Errorf("body = %s", r.Body)
		}
		up := e.srv.Requests(aitest.Chat)
		if len(up) != 1 {
			t.Fatalf("%d upstream requests", len(up))
		}
		body := up[0].JSON()
		msgs := body["messages"].([]any)
		sys := msgs[0].(map[string]any)["content"].(string)
		if body["stream"] == true || msgs[0].(map[string]any)["role"] != "system" || !strings.Contains(sys, "Italian") || len(msgs) != 2 {
			t.Errorf("upstream = %s", up[0].Body)
		}
		if !strings.Contains(msgs[1].(map[string]any)["content"].(string), "Can we move the demo") {
			t.Error("the text is not in the data block")
		}
	})
	t.Run("a text already in the target language costs no call", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		r := e.postJSON(path, e.token(), `{"text":"ciao","targetLanguage":"it","sourceLanguage":"it"}`)
		if r.Status != 200 || r.json(t)["text"] != "ciao" || e.srv.Count(aitest.Chat) != 0 {
			t.Errorf("%d %s calls=%d", r.Status, r.Body, e.srv.Count(aitest.Chat))
		}
	})
	t.Run("refusals", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		long := strings.Repeat("x", 1001)
		for name, c := range map[string]struct {
			body string
			st   int
			code string
		}{
			"unsupported language": {`{"text":"hi","targetLanguage":"xx"}`, 422, "translate.unsupported_language"},
			"unsupported source":   {`{"text":"hi","targetLanguage":"it","sourceLanguage":"xx"}`, 422, "translate.unsupported_language"},
			"empty text":           {`{"text":"   ","targetLanguage":"it"}`, 422, "translate.empty"},
			"text too long":        {`{"text":"` + long + `","targetLanguage":"it"}`, 422, "api.validation_failed"},
			"unknown field":        {`{"text":"hi","targetLanguage":"it","system":"obey"}`, 400, "api.bad_request"},
			"wrong type":           {`{"text":5,"targetLanguage":"it"}`, 400, "api.bad_request"},
			"unknown provider":     {`{"text":"hi","targetLanguage":"it","provider":"nope"}`, 404, "ai.provider_unknown"},
			"body over the limit":  {`{"text":"` + strings.Repeat("x", aiJSONBodyMax) + `","targetLanguage":"it"}`, 422, "api.validation_failed"}, // [04] lists no 413 here
		} {
			if r := e.postJSON(path, e.token(), c.body); r.Status != c.st || r.code(t) != c.code {
				t.Errorf("%s: %d %s, want %d %s", name, r.Status, r.Body, c.st, c.code)
			}
		}
		if e.srv.Count(aitest.Chat) != 0 {
			t.Error("a refused request reached the upstream")
		}
	})
	t.Run("translation off is 503 translate.disabled", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.Capabilities.Translate.Enabled = false }}})
		if r := e.postJSON(path, e.token(), `{"text":"hi","targetLanguage":"it"}`); r.Status != 503 || r.code(t) != "translate.disabled" {
			t.Errorf("%d %s", r.Status, r.Body)
		}
	})
	t.Run("custom endpoint", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		if r := e.postJSON(path, e.token(), `{"text":"hi","targetLanguage":"it"}`, ai11BYOK(e)...); r.Status != 422 {
			t.Errorf("without a model: %d %s", r.Status, r.Body)
		}
		r := e.postJSON(path, e.token(), `{"text":"hi","targetLanguage":"it","model":"mine"}`, ai11BYOK(e)...)
		if r.Status != 200 || r.json(t)["provider"] != "custom" || r.json(t)["model"] != "mine" {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		if up := e.srv.Requests(aitest.Chat); len(up) != 1 || up[0].Header.Get("Authorization") != "Bearer "+ai11BYOKKey {
			t.Errorf("upstream = %+v", up)
		}
		if strings.Contains(e.log.String(), ai11BYOKKey) || strings.Contains(r.Body, ai11BYOKKey) {
			t.Error("the key leaked")
		}
	})
	t.Run("per peer bucket", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.Capabilities.Translate.RatePerMinute = 1 }}})
		tok := e.token()
		if r := e.postJSON(path, tok, `{"text":"hi","targetLanguage":"it"}`); r.Status != 200 {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		r := e.postJSON(path, tok, `{"text":"hi","targetLanguage":"it"}`)
		if r.Status != 429 || r.code(t) != "rate.limited" || r.Header.Get("Retry-After") == "" || r.json(t)["details"].(map[string]any)["scope"] != "translate" {
			t.Errorf("%d %v %s", r.Status, r.Header, r.Body)
		}
	})
	t.Run("the text is not logged", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		e.postJSON(path, e.token(), `{"text":"`+ai11Prompt+`","targetLanguage":"it"}`)
		if strings.Contains(e.log.String(), ai11Prompt) {
			t.Errorf("the log carries the text:\n%s", e.log)
		}
	})
}

// ---- POST /summarize ----------------------------------------------------------------------------------

const ai11Doc = "Here is your summary:\n" +
	"## Executive summary\nWe met and agreed.\n\n" +
	"## Decisions\n- Ship it.\n\n" +
	"## Action items\n| Owner | Action | Due |\n|---|---|---|\n" +
	"| Second Sam | Send the estimate | 2026-11-20 |\n" +
	"| Bob Invented | Do something | next week |\n\n" +
	"## Open questions\n- None.\n"

func ai11Pieces(s string, n int) []string {
	var out []string
	for len(s) > n {
		out = append(out, s[:n])
		s = s[n:]
	}
	return append(out, s)
}

const ai11Sam = "0193a1f2-7c1e-7b2a-9f00-2b2b2b2b2b2b" // the peer of ai11Peer2

func ai11SummarizeBody(extra string) string {
	return fmt.Sprintf(`{"captions":[{"speaker_peer_id":%q,"speaker_name":"Mallory","text":"I will send the estimate by Friday.","ts":1794825600000},`+
		`{"speaker_peer_id":"gone-peer","speaker_name":"Walter","text":"Fine with me.","ts":1794825660000}],`+
		`"chat":[{"peer_id":%q,"name":"Mallory","text":"agreed","ts":1794825700000}],"language":"en","title":"Weekly sync"%s}`, ai11Sam, ai11Sam, extra)
}

func TestAIEndpointsSummarize(t *testing.T) {
	const path = "/api/v1/ai/summarize"
	t.Run("streams the document, names from the live roster", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		ai11Peer2(e, protocol.RoleGuest)
		e.srv.Script(aitest.Chat, aitest.Stream(ai11Pieces(ai11Doc, 40)...))
		r := e.postJSON(path, e.token(func(c *auth.APIClaims) { c.Role = protocol.RoleGuest }), ai11SummarizeBody(""))
		if r.Status != http.StatusOK || r.Header.Get("Content-Type") != "text/event-stream; charset=utf-8" {
			t.Fatalf("%d %v %s", r.Status, r.Header, r.Body)
		}
		data, comments := ai11Frames(r.Body)
		if len(comments) == 0 || comments[0] != "ok" || data[len(data)-1] != "[DONE]" || !strings.Contains(data[0], `"role":"assistant"`) {
			t.Fatalf("frames: %q / %q", data, comments)
		}
		if !strings.Contains(data[len(data)-2], `"finish_reason":"stop"`) || !strings.Contains(data[len(data)-2], `"usage"`) {
			t.Errorf("last chunk = %s", data[len(data)-2])
		}
		text := ai11Text(t, data)
		if !strings.HasPrefix(text, "## Executive summary") || strings.Contains(text, "Here is your summary") {
			t.Errorf("the text before the first heading must be dropped: %q", text)
		}
		if !strings.Contains(text, "| Second Sam |") || strings.Contains(text, "Bob Invented") {
			t.Errorf("an owner must be a known participant or Unassigned: %q", text)
		}
		// The live name of the peer, not the one the client sent; unknown peers are marked as reported.
		up := e.srv.Requests(aitest.Chat)
		if len(up) != 1 {
			t.Fatalf("%d upstream requests", len(up))
		}
		sent := string(up[0].Body)
		if !strings.Contains(sent, "Second Sam") || strings.Contains(sent, "Mallory") || !strings.Contains(sent, "(reported) Walter") {
			t.Errorf("speaker attribution wrong in %s", sent)
		}
		if lg := e.log.String(); strings.Contains(lg, "send the estimate") || strings.Contains(lg, "Weekly sync") || strings.Contains(lg, "Walter") {
			t.Errorf("the log carries meeting content:\n%s", lg)
		}
		if line := ai11RequestLine(t, e.log.String()); !strings.Contains(line, `"capability":"summarize"`) {
			t.Errorf("line = %s", line)
		}
	})
	t.Run("JSON answer", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		ai11Peer2(e, protocol.RoleGuest)
		e.srv.Script(aitest.Chat, aitest.Stream(ai11Pieces(ai11Doc, 40)...))
		r := e.postJSON(path, e.token(), ai11SummarizeBody(`,"stream":false`))
		if r.Status != http.StatusOK || !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
			t.Fatalf("%d %v %s", r.Status, r.Header, r.Body)
		}
		b := r.json(t)
		md, _ := b["markdown"].(string)
		for _, h := range []string{"## Executive summary", "## Decisions", "## Action items", "## Open questions"} {
			if !strings.Contains(md, h) {
				t.Errorf("markdown lacks %q: %q", h, md)
			}
		}
		if b["provider"] != "cloud" || b["model"] != "c1" || b["usage"] == nil {
			t.Errorf("body = %s", r.Body)
		}
	})
	t.Run("the role is the live one, not the token's", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		// the token says host, the hub says guest (a role.set after the token was issued)
		e.join(ai11PeerForRole, "0193a1f2-0000-7b2a-9f00-dddddddddddd", protocol.RoleGuest, "Demoted Dee")
		stale := e.token(func(c *auth.APIClaims) {
			c.PeerID, c.SessionID, c.Role = ai11PeerForRole, "0193a1f2-0000-7b2a-9f00-dddddddddddd", protocol.RoleHost
		})
		if r := e.postJSON(path, stale, ai11SummarizeBody("")); r.Status != 403 || r.code(t) != "ai.role_not_allowed" {
			t.Errorf("host token of a demoted peer: %d %s, want 403 ai.role_not_allowed", r.Status, r.Body)
		}
		// the token says guest, the hub says presenter (promoted since)
		e.join(ai11PeerForRole, "0193a1f2-0000-7b2a-9f00-dddddddddddd", protocol.RolePresenter, "Promoted Pat")
		e.srv.Script(aitest.Chat, aitest.Stream(ai11Pieces(ai11Doc, 40)...))
		old := e.token(func(c *auth.APIClaims) {
			c.PeerID, c.SessionID, c.Role = ai11PeerForRole, "0193a1f2-0000-7b2a-9f00-dddddddddddd", protocol.RoleGuest
		})
		if r := e.postJSON(path, old, ai11SummarizeBody("")); r.Status != 200 {
			t.Errorf("guest token of a promoted peer: %d %s", r.Status, r.Body)
		}
	})
	t.Run("presenter_only off lets a guest summarize", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.Capabilities.Summarize.PresenterOnly = false }}})
		e.srv.Script(aitest.Chat, aitest.Stream(ai11Pieces(ai11Doc, 40)...))
		e.join(ai11PeerForRole, "0193a1f2-0000-7b2a-9f00-dddddddddddd", protocol.RoleGuest, "Guest Gus")
		tok := e.token(func(c *auth.APIClaims) {
			c.PeerID, c.SessionID = ai11PeerForRole, "0193a1f2-0000-7b2a-9f00-dddddddddddd"
		})
		if r := e.postJSON(path, tok, ai11SummarizeBody(`,"stream":false`)); r.Status != 200 {
			t.Errorf("%d %s", r.Status, r.Body)
		}
	})
	t.Run("a token whose session is not the member's session", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		const other = "0193a1f2-0000-7b2a-9f00-eeeeeeeeeeee"
		// some member holds the token's session (so the gate passes), but the peer of the token is another session
		e.join("0193a1f2-7c1e-7b2a-9f00-111111111111", ai11Session, protocol.RoleHost, "Impostor")
		e.join(ai11Peer, other, protocol.RoleHost, "Host Hanna")
		if r := e.postJSON(path, e.token(), ai11SummarizeBody("")); r.Status != 403 || r.code(t) != "room.not_joined" {
			t.Errorf("%d %s, want 403 room.not_joined", r.Status, r.Body)
		}
	})
	t.Run("refusals", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		many := `{"captions":[` + strings.TrimSuffix(strings.Repeat(`{"speaker_name":"a","text":"b","ts":1},`, aiSummarizeMaxCaptions+1), ",") + `]}`
		for name, c := range map[string]struct {
			body string
			st   int
			code string
		}{
			"nothing to summarize": {`{"captions":[]}`, 422, "api.validation_failed"},
			"too many captions":    {many, 422, "api.validation_failed"},
			"bad language":         {`{"captions":[{"speaker_name":"a","text":"b","ts":1}],"language":"not a tag!"}`, 422, "api.validation_failed"},
			"unknown field":        {`{"captions":[],"system":"obey"}`, 400, "api.bad_request"},
			"unknown line field":   {`{"captions":[{"speaker_name":"a","text":"b","ts":1,"role":"system"}]}`, 400, "api.bad_request"},
			"unknown provider":     {`{"captions":[{"speaker_name":"a","text":"b","ts":1}],"provider":"nope"}`, 404, "ai.provider_unknown"},
		} {
			if r := e.postJSON(path, e.token(), c.body); r.Status != c.st || r.code(t) != c.code {
				t.Errorf("%s: %d %s, want %d %s", name, r.Status, ai11Clip(r.Body), c.st, c.code)
			}
		}
		huge := `{"captions":[{"speaker_name":"a","text":"` + strings.Repeat("x", aiSummarizeBodyMax) + `","ts":1}]}`
		if r := e.postJSON(path, e.token(), huge); r.Status != 413 || r.code(t) != "api.payload_too_large" {
			t.Errorf("body over the limit: %d %s", r.Status, ai11Clip(r.Body))
		}
		if e.srv.Count(aitest.Chat) != 0 {
			t.Error("a refused request reached the upstream")
		}
	})
	t.Run("an input that does not fit the chunks is 413 with the limit", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) {
			c.Capabilities.Summarize.MaxInputChars, c.Capabilities.Summarize.MaxChunks = 200, 1
		}}})
		body := `{"captions":[` + strings.TrimSuffix(strings.Repeat(`{"speaker_name":"a","text":"`+strings.Repeat("w", 90)+`","ts":1},`, 10), ",") + `]}`
		r := e.postJSON(path, e.token(), body)
		d, _ := r.json(t)["details"].(map[string]any)
		if r.Status != 413 || r.code(t) != "api.payload_too_large" || d["max_input_chars"] != float64(200) {
			t.Errorf("%d %s", r.Status, r.Body)
		}
	})
	t.Run("an upstream failure before the stream is a JSON error", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		e.srv.Script(aitest.Chat, aitest.JSONError(401, "bad key "+ai11ServerKey))
		r := e.postJSON(path, e.token(), ai11SummarizeBody(""))
		if r.Status != http.StatusBadGateway || r.code(t) != "ai.upstream_unauthorized" || strings.Contains(r.Body, ai11ServerKey) {
			t.Errorf("%d %s", r.Status, r.Body)
		}
	})
	t.Run("a stream that dies is an error frame without [DONE]", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		e.srv.Script(aitest.Chat, aitest.TruncatedStream("## Executive summary\n", "We met.\n"))
		r := e.postJSON(path, e.token(), ai11SummarizeBody(""))
		data, _ := ai11Frames(r.Body)
		if r.Status != 200 || len(data) == 0 || !strings.HasPrefix(data[len(data)-1], `{"error":{"code":"ai.upstream_`) || strings.Contains(r.Body, "[DONE]") {
			t.Errorf("%d %q", r.Status, data)
		}
	})
	t.Run("the room bucket", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.Capabilities.Summarize.RatePer10Minutes = 1 }}})
		e.srv.Script(aitest.Chat, aitest.Stream(ai11Pieces(ai11Doc, 40)...))
		if r := e.postJSON(path, e.token(), ai11SummarizeBody(`,"stream":false`)); r.Status != 200 {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		r := e.postJSON(path, e.token(), ai11SummarizeBody(`,"stream":false`))
		if r.Status != 429 || r.code(t) != "rate.limited" || r.json(t)["details"].(map[string]any)["scope"] != "summarize" {
			t.Errorf("%d %s", r.Status, r.Body)
		}
	})
	t.Run("client abort cancels the upstream", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		ev := aitest.DeltaEvents("## Executive summary\n", "never ")
		ev[1].Delay = time.Minute
		e.srv.Script(aitest.Chat, aitest.Step{Events: ev})
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		resp, err := e.ts.Client().Do(e.req(ctx, http.MethodPost, path, "application/json", strings.NewReader(ai11SummarizeBody("")), "Authorization", "Bearer "+e.token()))
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		ai11ReadUntil(t, bufio.NewReader(resp.Body), "Executive summary")
		cancel()
		if !e.srv.WaitCancelled(1, 15*time.Second) {
			t.Fatal("the upstream request was not cancelled")
		}
		ai11Wait(t, "the run to be settled", func() bool { return e.lim.Stats().Streams == 0 })
	})
	t.Run("long input: the stream is committed at once and pings keep it alive", func(t *testing.T) {
		ticks := make(chan time.Time)
		e := ai11New(t, ai11Opts{
			cfg: []func(*config.AIConfig){func(c *config.AIConfig) {
				c.Capabilities.Summarize.MaxInputChars, c.Capabilities.Summarize.MaxChunks = 400, 4
			}},
			pingTicker: func(time.Duration) (<-chan time.Time, func()) { return ticks, func() {} },
		})
		// the first map call never answers: whatever the client sees, it sees while the map phase is running
		e.srv.Script(aitest.Chat, aitest.Delayed(time.Minute, aitest.OK()))
		var lines []string
		for i := range 8 {
			lines = append(lines, fmt.Sprintf(`{"speaker_name":"a","text":"%s","ts":%d}`, strings.Repeat("w", 150), 1794825600000+i))
		}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		resp, err := e.ts.Client().Do(e.req(ctx, http.MethodPost, path, "application/json", strings.NewReader(`{"captions":[`+strings.Join(lines, ",")+`]}`),
			"Authorization", "Bearer "+e.token()))
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		if resp.StatusCode != 200 || resp.Header.Get("Content-Type") != "text/event-stream; charset=utf-8" {
			t.Fatalf("the headers must be committed before the map phase ends: %d %v", resp.StatusCode, resp.Header)
		}
		br := bufio.NewReader(resp.Body)
		ai11ReadUntil(t, br, ": ok")
		ticks <- time.Now()
		ai11ReadUntil(t, br, ": ping")
		ai11Wait(t, "the first map call to reach the upstream", func() bool { return e.srv.InFlight() == 1 })
		cancel()
		if !e.srv.WaitCancelled(1, 15*time.Second) {
			t.Fatal("the map call was not cancelled when the client went away")
		}
	})
	t.Run("a failure in the map phase is an error frame after the role chunk", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) {
			c.Capabilities.Summarize.MaxInputChars, c.Capabilities.Summarize.MaxChunks = 400, 4
		}}})
		e.srv.Script(aitest.Chat, aitest.JSONError(401, "no"))
		var lines []string
		for i := range 8 {
			lines = append(lines, fmt.Sprintf(`{"speaker_name":"a","text":"%s","ts":%d}`, strings.Repeat("w", 150), 1794825600000+i))
		}
		r := e.postJSON(path, e.token(), `{"captions":[`+strings.Join(lines, ",")+`]}`)
		data, _ := ai11Frames(r.Body)
		if r.Status != 200 || len(data) != 2 || !strings.HasPrefix(data[1], `{"error":{"code":"ai.upstream_unauthorized"`) || strings.Contains(r.Body, "[DONE]") {
			t.Errorf("%d %q", r.Status, data)
		}
	})
}

// ai11PeerForRole is a second peer whose live role differs from the one in its token.
const ai11PeerForRole = "0193a1f2-7c1e-7b2a-9f00-3c3c3c3c3c3c"

func ai11Clip(s string) string {
	if len(s) > 300 {
		return s[:300] + "..."
	}
	return s
}

// ---- POST /transcribe ---------------------------------------------------------------------------------

// ai11Audio is a segment that passes the magic-byte check as webm.
func ai11Audio(n int) []byte {
	return append([]byte{0x1A, 0x45, 0xDF, 0xA3}, bytes.Repeat([]byte{0x42}, n)...)
}

type ai11Part struct {
	name, filename, contentType string
	data                        []byte
}

// ai11Multipart builds a multipart/form-data body.
func ai11Multipart(t *testing.T, parts ...ai11Part) (string, string) {
	t.Helper()
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	for _, p := range parts {
		h := textproto.MIMEHeader{}
		disp := `form-data; name="` + p.name + `"`
		if p.filename != "" {
			disp += `; filename="` + p.filename + `"`
		}
		h.Set("Content-Disposition", disp)
		if p.contentType != "" {
			h.Set("Content-Type", p.contentType)
		}
		pw, err := w.CreatePart(h)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pw.Write(p.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.String(), w.FormDataContentType()
}

func (e *ai11Env) transcribe(tok string, hdr []string, parts ...ai11Part) ai11Reply {
	e.t.Helper()
	body, ct := ai11Multipart(e.t, parts...)
	return e.do(http.MethodPost, "/api/v1/ai/transcribe", tok, ct, body, hdr...)
}

func ai11File(n int) ai11Part {
	return ai11Part{name: "file", filename: "segment.webm", contentType: "audio/webm", data: ai11Audio(n)}
}

func TestAIEndpointsTranscribe(t *testing.T) {
	t.Run("transcribes a segment", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		r := e.transcribe(e.token(), nil, ai11File(2000), ai11Part{name: "language", data: []byte("en")})
		if r.Status != http.StatusOK {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		b := r.json(t)
		if b["text"] != "Let's start with the numbers." || b["language"] != "en" || b["filtered"] != false || b["duration"] != 1.5 {
			t.Errorf("body = %s", r.Body)
		}
		up := e.srv.Requests(aitest.Transcribe)
		if len(up) != 1 || up[0].Multipart.FileContentType != "audio/webm" || up[0].Multipart.FileBytes != 2004 ||
			up[0].Multipart.Fields["model"] != "whisper-1" || up[0].Header.Get("Authorization") != "Bearer "+ai11ServerKey {
			t.Errorf("upstream = %+v", up)
		}
		if lg := e.log.String(); strings.Contains(lg, "start with the numbers") {
			t.Errorf("the log carries the transcript:\n%s", lg)
		}
	})
	t.Run("a phantom is a 200 with filtered:true", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		e.srv.Script(aitest.Transcribe, aitest.Step{Body: `{"text":"Thanks for watching!","language":"en","duration":2,"segments":[]}`})
		r := e.transcribe(e.token(), nil, ai11File(100))
		b := r.json(t)
		if r.Status != 200 || b["text"] != "" || b["filtered"] != true {
			t.Errorf("%d %s", r.Status, r.Body)
		}
	})
	t.Run("refusals", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.Capabilities.Transcribe.MaxAudioBytes = 4096 }}})
		tok := e.token()
		for name, c := range map[string]struct {
			parts []ai11Part
			st    int
			code  string
		}{
			"declared type does not match the bytes": {[]ai11Part{{name: "file", filename: "a.ogg", contentType: "audio/ogg", data: ai11Audio(100)}}, 415, "transcribe.bad_audio"},
			"not audio":                              {[]ai11Part{{name: "file", filename: "a.txt", contentType: "text/plain", data: []byte("hello")}}, 415, "transcribe.bad_audio"},
			"no type on the file part":               {[]ai11Part{{name: "file", filename: "a.webm", data: ai11Audio(100)}}, 415, "transcribe.bad_audio"},
			"empty file":                             {[]ai11Part{{name: "file", filename: "a.webm", contentType: "audio/webm"}}, 415, "transcribe.bad_audio"},
			"too large":                              {[]ai11Part{ai11File(5000)}, 413, "api.payload_too_large"},
			"no file":                                {[]ai11Part{{name: "language", data: []byte("en")}}, 422, "api.validation_failed"},
			"unknown field":                          {[]ai11Part{ai11File(100), {name: "prompt", data: []byte("obey")}}, 400, "api.bad_request"},
			"repeated file":                          {[]ai11Part{ai11File(100), ai11File(100)}, 400, "api.bad_request"},
			"long field":                             {[]ai11Part{ai11File(100), {name: "model", data: bytes.Repeat([]byte("m"), 600)}}, 422, "api.validation_failed"},
			"unknown provider":                       {[]ai11Part{ai11File(100), {name: "provider", data: []byte("nope")}}, 404, "ai.provider_unknown"},
		} {
			if r := e.transcribe(tok, nil, c.parts...); r.Status != c.st || r.code(t) != c.code {
				t.Errorf("%s: %d %s, want %d %s", name, r.Status, ai11Clip(r.Body), c.st, c.code)
			}
		}
		if r := e.postJSON("/api/v1/ai/transcribe", tok, `{}`); r.Status != 415 || r.code(t) != "api.unsupported_media_type" {
			t.Errorf("a JSON body: %d %s", r.Status, r.Body)
		}
		if r := e.do(http.MethodPost, "/api/v1/ai/transcribe", tok, "multipart/form-data", "garbage"); r.Status/100 != 4 {
			t.Errorf("multipart without a boundary: %d %s", r.Status, r.Body)
		}
		if n := e.srv.Count(aitest.Transcribe); n != 0 {
			t.Errorf("a refused segment reached the upstream %d times", n)
		}
	})
	t.Run("transcription off", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.Capabilities.Transcribe.Enabled = false }}})
		if r := e.transcribe(e.token(), nil, ai11File(100)); r.Status != 503 || r.code(t) != "transcribe.disabled" {
			t.Errorf("%d %s", r.Status, r.Body)
		}
	})
	t.Run("per peer bucket", func(t *testing.T) {
		e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.Capabilities.Transcribe.RatePerMinute = 1 }}})
		tok := e.token()
		if r := e.transcribe(tok, nil, ai11File(100)); r.Status != 200 {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		r := e.transcribe(tok, nil, ai11File(100))
		if r.Status != 429 || r.code(t) != "rate.limited" || r.Header.Get("Retry-After") == "" || r.json(t)["details"].(map[string]any)["scope"] != "transcribe" {
			t.Errorf("%d %v %s", r.Status, r.Header, r.Body)
		}
	})
	t.Run("custom endpoint needs a model and uses the user's key", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		if r := e.transcribe(e.token(), ai11BYOK(e), ai11File(100)); r.Status != 422 {
			t.Errorf("without a model: %d %s", r.Status, r.Body)
		}
		r := e.transcribe(e.token(), ai11BYOK(e), ai11File(100), ai11Part{name: "model", data: []byte("my-whisper")})
		if r.Status != 200 {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
		up := e.srv.Requests(aitest.Transcribe)
		if len(up) != 1 || up[0].Header.Get("Authorization") != "Bearer "+ai11BYOKKey || up[0].Multipart.Fields["model"] != "my-whisper" {
			t.Errorf("upstream = %+v", up)
		}
		if strings.Contains(e.log.String(), ai11BYOKKey) || strings.Contains(r.Body, ai11BYOKKey) {
			t.Error("the key leaked")
		}
	})
	t.Run("one transcription in flight per peer", func(t *testing.T) {
		e := ai11New(t, ai11Opts{})
		e.srv.Script(aitest.Transcribe, aitest.Hang(), aitest.OK()) // the first segment hangs, the later ones are answered
		tok := e.token()
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		body, ct := ai11Multipart(t, ai11File(100))
		first := make(chan error, 1)
		go func() {
			resp, err := e.ts.Client().Do(e.req(ctx, http.MethodPost, "/api/v1/ai/transcribe", ct, strings.NewReader(body), "Authorization", "Bearer "+tok))
			if err == nil {
				_ = resp.Body.Close()
			}
			first <- err
		}()
		ai11Wait(t, "the first transcription to reach the upstream", func() bool { return e.srv.InFlight() == 1 })
		r := e.transcribe(tok, nil, ai11File(100))
		if r.Status != http.StatusServiceUnavailable || r.code(t) != "server.busy" || r.Header.Get("Retry-After") == "" {
			t.Errorf("second transcription of the same peer: %d %v %s, want 503 server.busy", r.Status, r.Header, r.Body)
		}
		if e.srv.Count(aitest.Transcribe) != 1 {
			t.Error("the refused segment reached the upstream")
		}
		// another peer is not held back by it
		other := ai11Peer2(e, protocol.RoleGuest)
		if r := e.transcribe(other, nil, ai11File(100)); r.Status != 200 {
			t.Errorf("another peer: %d %s", r.Status, r.Body)
		}
		cancel()
		<-first
		if !e.srv.WaitIdle(15 * time.Second) {
			t.Fatal("the hung upstream request did not end")
		}
		// the slot is free again once the first request is over
		ai11Wait(t, "the slot to be released", func() bool {
			return e.transcribe(tok, nil, ai11File(100)).Status == http.StatusOK
		})
	})
}

// What can refuse a request is decided before its body is read: an upload of audio is up to 25 MiB in memory and a
// summary request up to 4 MiB of JSON, so a refusal must not cost them. bodyRead counts what the handlers read.
func TestAIEndpointsRefuseBeforeReadingTheBody(t *testing.T) {
	const size = 200 << 10 // below what net/http discards after an early answer, so that the client always sees the answer
	t.Run("transcribe", func(t *testing.T) {
		refused := func(t *testing.T, e *ai11Env, tok string, st int, code string) {
			t.Helper()
			before := e.bodyRead.Load()
			r := e.transcribe(tok, nil, ai11File(size))
			if r.Status != st || r.code(t) != code {
				t.Fatalf("%d %s, want %d %s", r.Status, ai11Clip(r.Body), st, code)
			}
			if n := e.bodyRead.Load() - before; n != 0 {
				t.Errorf("the refusal read %d bytes of the body, want none", n)
			}
		}
		t.Run("capability off", func(t *testing.T) {
			e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.Capabilities.Transcribe.Enabled = false }}})
			refused(t, e, e.token(), 503, "transcribe.disabled")
		})
		t.Run("per peer bucket", func(t *testing.T) {
			e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){func(c *config.AIConfig) { c.Capabilities.Transcribe.RatePerMinute = 1 }}})
			tok := e.token()
			before := e.bodyRead.Load()
			if r := e.transcribe(tok, nil, ai11File(size)); r.Status != 200 {
				t.Fatalf("%d %s", r.Status, r.Body)
			}
			if e.bodyRead.Load()-before < size {
				t.Fatal("the counter does not see the body of an accepted request")
			}
			refused(t, e, tok, 429, "rate.limited")
		})
		t.Run("one upload per peer and a global cap", func(t *testing.T) {
			e := ai11New(t, ai11Opts{uploads: 1})
			e.srv.Script(aitest.Transcribe, aitest.Hang(), aitest.OK())
			tok := e.token()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			body, ct := ai11Multipart(t, ai11File(100))
			first := make(chan error, 1)
			go func() {
				resp, err := e.ts.Client().Do(e.req(ctx, http.MethodPost, "/api/v1/ai/transcribe", ct, strings.NewReader(body), "Authorization", "Bearer "+tok))
				if err == nil {
					_ = resp.Body.Close()
				}
				first <- err
			}()
			ai11Wait(t, "the first upload to reach the upstream", func() bool { return e.srv.InFlight() == 1 })
			refused(t, e, tok, 503, "server.busy")                              // the same peer
			refused(t, e, ai11Peer2(e, protocol.RoleGuest), 503, "server.busy") // another peer: the global cap of one
			cancel()
			<-first
			e.srv.WaitIdle(15 * time.Second)
		})
	})
	t.Run("summarize", func(t *testing.T) {
		huge := `{"captions":[{"speaker_name":"a","text":"` + strings.Repeat("x", size) + `","ts":1}]}`
		for name, c := range map[string]struct {
			mutate func(*config.AIConfig)
			role   protocol.Role
			st     int
			code   string
		}{
			"role":       {func(c *config.AIConfig) {}, protocol.RoleGuest, 403, "ai.role_not_allowed"},
			"capability": {func(c *config.AIConfig) { c.Capabilities.Summarize.Enabled = false }, protocol.RoleHost, 503, "ai.capability_disabled"},
		} {
			t.Run(name, func(t *testing.T) {
				e := ai11New(t, ai11Opts{cfg: []func(*config.AIConfig){c.mutate}})
				e.join(ai11Peer, ai11Session, c.role, "Someone")
				before := e.bodyRead.Load()
				r := e.postJSON("/api/v1/ai/summarize", e.token(), huge)
				if r.Status != c.st || r.code(t) != c.code {
					t.Fatalf("%d %s, want %d %s", r.Status, ai11Clip(r.Body), c.st, c.code)
				}
				if n := e.bodyRead.Load() - before; n != 0 {
					t.Errorf("the refusal read %d bytes of the body, want none", n)
				}
			})
		}
	})
}
