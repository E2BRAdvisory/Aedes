package ai

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"
	"unicode/utf8"

	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Golden files are rewritten when AEDES_UPDATE_GOLDEN=1 is set in the environment (no flag is
// registered): AEDES_UPDATE_GOLDEN=1 go -C backend test -run TestSSEGolden ./internal/ai/
var t03aiUpdate = os.Getenv("AEDES_UPDATE_GOLDEN") == "1"

// t03aiRender dumps what a StreamReader makes of an input, one line per event, ending with the
// terminal error (or "eof").
func t03aiRender(r io.Reader) string {
	sr := NewStreamReader(r, []string{"sk-abcdefgh12345678"})
	var b strings.Builder
	for i := 0; i < 1000; i++ {
		ev, err := sr.Next()
		if err != nil {
			var ue *UpstreamError
			switch {
			case errors.Is(err, io.EOF):
				b.WriteString("eof\n")
			case errors.As(err, &ue):
				fmt.Fprintf(&b, "error code=%s reason=%s status=%d msg=%q\n", ue.Code, ue.Reason, ue.Status, ue.Message)
			default:
				fmt.Fprintf(&b, "error other=%v\n", err)
			}
			return b.String()
		}
		switch ev.Kind {
		case StreamHeartbeat:
			b.WriteString("heartbeat\n")
		case StreamDone:
			b.WriteString("done\n")
		case StreamDelta:
			fmt.Fprintf(&b, "delta %q", ev.Delta)
			if ev.FinishReason != "" {
				fmt.Fprintf(&b, " finish=%s", ev.FinishReason)
			}
			if ev.Usage != nil {
				fmt.Fprintf(&b, " usage=%d/%d/%d", ev.Usage.PromptTokens, ev.Usage.CompletionTokens, ev.Usage.TotalTokens)
			}
			if ev.HasReasoning {
				b.WriteString(" reasoning")
			}
			b.WriteByte('\n')
		}
	}
	return b.String() + "runaway\n"
}

func TestSSEGolden(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("testdata", "sse", "*.txt"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no fixtures: %v", err)
	}
	for _, f := range files {
		t.Run(strings.TrimSuffix(filepath.Base(f), ".txt"), func(t *testing.T) {
			in, err := os.ReadFile(f)
			if err != nil {
				t.Fatal(err)
			}
			got := t03aiRender(bytes.NewReader(in))
			golden := strings.TrimSuffix(f, ".txt") + ".golden"
			if t03aiUpdate {
				if err := os.WriteFile(golden, []byte(got), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			want, err := os.ReadFile(golden)
			if err != nil {
				t.Fatal(err)
			}
			if got != string(want) {
				t.Errorf("whole read:\n%s\nwant:\n%s", got, want)
			}
			// The same stream, a byte or three at a time, parses identically: events split
			// between reads (and runes split between reads) change nothing.
			if g := t03aiRender(iotest.OneByteReader(bytes.NewReader(in))); g != string(want) {
				t.Errorf("one byte reads:\n%s\nwant:\n%s", g, want)
			}
			if g := t03aiRender(&t03aiChunked{data: in, n: 3}); g != string(want) {
				t.Errorf("3 byte reads:\n%s\nwant:\n%s", g, want)
			}
		})
	}
}

type t03aiChunked struct {
	data []byte
	n    int
}

func (c *t03aiChunked) Read(p []byte) (int, error) {
	if len(c.data) == 0 {
		return 0, io.EOF
	}
	n := min(c.n, len(p), len(c.data))
	copy(p, c.data[:n])
	c.data = c.data[n:]
	return n, nil
}

func TestSSEParser(t *testing.T) {
	big := strings.Repeat("x", SSEMaxLineBytes+1)
	cases := []struct {
		name, in, want string
	}{
		{"lf", "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\ndata: [DONE]\n\n", "delta \"a\"\ndone\neof\n"},
		{"no space after colon", "data:{\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\ndata:[DONE]\n\n", "delta \"a\"\ndone\neof\n"},
		{"cr lf and cr mixed", "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"b\"}}]}\r\rdata: [DONE]\n\n", "delta \"a\"\ndelta \"b\"\ndone\neof\n"},
		{"cr then lf in the next read is one terminator", "data: [DONE]\r\n\r\n", "done\neof\n"},
		{"comment only", ": hi\n\n", "heartbeat\nerror code=ai.upstream_unavailable reason=stream_interrupted status=0 msg=\"\"\n"},
		{"id retry event ignored", "id: 7\nretry: 100\nevent: message\ndata: [DONE]\n\n", "done\neof\n"},
		{"unknown field and no colon", "foo: bar\ndata\n\ndata: [DONE]\n\n", "done\neof\n"},
		{"empty data event skipped", "data:\n\ndata: [DONE]\n\n", "done\neof\n"},
		{"done without final blank line", "data: [DONE]\n", "done\neof\n"},
		{"done without any newline", "data: [DONE]", "done\neof\n"},
		{"done with crlf and no blank line", "data: [DONE]\r\n", "done\neof\n"},
		{"done with cr and no blank line", "data: [DONE]\r", "done\neof\n"},
		{"other event without blank line is dropped", "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}", "error code=ai.upstream_unavailable reason=stream_interrupted status=0 msg=\"\"\n"},
		{"partial done is not done", "data: [DON", "error code=ai.upstream_unavailable reason=stream_interrupted status=0 msg=\"\"\n"},
		{"tolerant usage", "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1.9,\"completion_tokens\":1e30,\"total_tokens\":\"x\"}}\n\ndata: [DONE]\n\n", "delta \"\" usage=1/1073741824/0\ndone\neof\n"},
		{"unusable usage is ignored", "data: {\"choices\":[],\"usage\":\"nope\"}\n\ndata: [DONE]\n\n", "delta \"\"\ndone\neof\n"},
		{"non string fields are ignored", "data: {\"id\":5,\"model\":[],\"choices\":[{\"index\":0,\"delta\":{\"content\":7,\"reasoning\":3},\"finish_reason\":9}]}\n\ndata: [DONE]\n\n", "delta \"\"\ndone\neof\n"},
		{"non string content next to a good one", "data: {\"choices\":[{\"delta\":{\"content\":{\"a\":1}}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n", "delta \"\"\ndelta \"ok\"\ndone\neof\n"},
		{"eof without done", "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n", "delta \"a\"\nerror code=ai.upstream_unavailable reason=stream_interrupted status=0 msg=\"\"\n"},
		{"empty body", "", "error code=ai.upstream_unavailable reason=stream_interrupted status=0 msg=\"\"\n"},
		{"data after done ignored", "data: [DONE]\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"late\"}}]}\n\n", "done\neof\n"},
		{"malformed json", "data: nope\n\n", "error code=ai.upstream_bad_response reason=malformed status=0 msg=\"\"\n"},
		{"json array", "data: []\n\n", "error code=ai.upstream_bad_response reason=malformed status=0 msg=\"\"\n"},
		{"error null is not an error", "data: {\"error\":null,\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\ndata: [DONE]\n\n", "delta \"a\"\ndone\neof\n"},
		{"line over the limit", "data: " + big + "\n\n", "error code=ai.upstream_response_too_large reason=too_large status=0 msg=\"\"\n"},
		{"event over the limit across data lines", "data: " + big[:SSEMaxLineBytes-10] + "\ndata: " + big[:100] + "\n\n", "error code=ai.upstream_response_too_large reason=too_large status=0 msg=\"\"\n"},
		{"only choice 0 is read", "data: {\"choices\":[{\"index\":1,\"delta\":{\"content\":\"other\"}},{\"index\":0,\"delta\":{\"content\":\"mine\"}}]}\n\ndata: [DONE]\n\n", "delta \"mine\"\ndone\neof\n"},
		{"finish reason must be a plain token", "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"<script>\"}]}\n\ndata: [DONE]\n\n", "delta \"\"\ndone\neof\n"},
		{"negative usage clamps", "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":-5,\"completion_tokens\":2,\"total_tokens\":-1}}\n\ndata: [DONE]\n\n", "delta \"\" usage=0/2/0\ndone\neof\n"},
		{"numeric code 429 is rate limited", "data: {\"error\":{\"message\":\"slow down\",\"code\":429}}\n\n", "error code=ai.upstream_rate_limited reason=stream_interrupted status=429 msg=\"slow down\"\n"},
		{"content filter in band", "data: {\"error\":{\"message\":\"blocked\",\"code\":\"content_filter\"}}\n\n", "error code=ai.content_rejected reason=content_filter status=0 msg=\"blocked\"\n"},
		{"in band error hides the key", "event: error\ndata: {\"error\":{\"message\":\"bad key sk-abcdefgh12345678\"}}\n\n", "error code=ai.upstream_unavailable reason=stream_interrupted status=0 msg=\"bad key [redacted]\"\n"},
		{"error event with empty data", "event: error\n\n", "error code=ai.upstream_unavailable reason=stream_interrupted status=0 msg=\"\"\n"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for _, mk := range []func() io.Reader{
				func() io.Reader { return strings.NewReader(tc.in) },
				func() io.Reader { return iotest.OneByteReader(strings.NewReader(tc.in)) },
			} {
				if got := t03aiRender(mk()); got != tc.want {
					t.Fatalf("got:\n%s\nwant:\n%s", got, tc.want)
				}
			}
		})
	}
}

func TestSSEParserReadErrors(t *testing.T) {
	boom := errors.New("connection reset by peer 10.0.0.1")
	sr := NewStreamReader(io.MultiReader(strings.NewReader("data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\ndata: {\"cho"), iotest.ErrReader(boom)), nil)
	if ev, err := sr.Next(); err != nil || ev.Delta != "a" {
		t.Fatalf("first: %+v %v", ev, err)
	}
	_, err := sr.Next()
	var ue *UpstreamError
	if !errors.As(err, &ue) || ue.Reason != ReasonInterrupted || strings.Contains(err.Error(), "10.0.0.1") {
		t.Fatalf("a read error is an interrupted stream without the cause text: %v", err)
	}
	if m := MapError(err); m.Code != protocol.CodeAIUpstreamUnavailable {
		t.Fatalf("mapped to %s", m.Code)
	}
	// A cancellation stays a cancellation.
	sr = NewStreamReader(iotest.ErrReader(ErrClientClosed), nil)
	if _, err := sr.Next(); !errors.Is(err, ErrClientClosed) {
		t.Fatalf("got %v", err)
	}
}

func TestSSEDeltaSanitation(t *testing.T) {
	in := "a\u202eb\u2066c\u2069d\x07e\u0085f\tg\nh\u00e9\U0001F600\x7f"
	if got, want := sanitizeDelta(in), "abcde"+"f\tg\nh\u00e9\U0001F600"; got != want {
		t.Fatalf("got %q want %q", got, want)
	}
}

func TestSSEReasoningNeverExposed(t *testing.T) {
	in := "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"TOP-SECRET-THOUGHT\",\"reasoning\":\"TOP-SECRET-THOUGHT\"}}]}\n\ndata: [DONE]\n\n"
	sr := NewStreamReader(strings.NewReader(in), nil)
	ev, err := sr.Next()
	if err != nil || ev.Delta != "" || !ev.HasReasoning {
		t.Fatalf("%+v %v", ev, err)
	}
	if strings.Contains(fmt.Sprintf("%+v", ev), "TOP-SECRET") {
		t.Fatal("reasoning text kept in the event")
	}
}

func FuzzSSEParser(f *testing.F) {
	files, _ := filepath.Glob(filepath.Join("testdata", "sse", "*.txt"))
	for _, p := range files {
		if b, err := os.ReadFile(p); err == nil {
			f.Add(b, uint8(1))
			f.Add(b, uint8(7))
		}
	}
	f.Add([]byte("data: [DONE]\r\r\n\n:\n"), uint8(2))
	f.Fuzz(func(t *testing.T, in []byte, n uint8) {
		whole := t03aiRender(bytes.NewReader(in))
		if strings.HasSuffix(whole, "runaway\n") {
			t.Fatal("parser did not terminate")
		}
		split := t03aiRender(&t03aiChunked{data: in, n: int(n%16) + 1})
		if whole != split {
			t.Fatalf("read size changes the result:\n%s\nvs\n%s", whole, split)
		}
		sr := NewStreamReader(bytes.NewReader(in), nil)
		for {
			ev, err := sr.Next()
			if err != nil {
				break
			}
			if !utf8.ValidString(ev.Delta) || sanitizeDelta(ev.Delta) != ev.Delta {
				t.Fatalf("unsanitised delta %q", ev.Delta)
			}
		}
	})
}
