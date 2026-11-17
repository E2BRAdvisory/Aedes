package ai

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

func TestErrorMappingStatusTable(t *testing.T) {
	explicit := map[int][2]any{
		301: {protocol.CodeAIUpstreamRedirect, 502}, 400: {protocol.CodeAIUpstreamRejected, 422}, 404: {protocol.CodeAIUpstreamRejected, 422},
		422: {protocol.CodeAIUpstreamRejected, 422}, 401: {protocol.CodeAIUpstreamUnauthorized, 502}, 403: {protocol.CodeAIUpstreamUnauthorized, 502},
		413: {protocol.CodeAPIPayloadTooLarge, 413}, 429: {protocol.CodeAIUpstreamRateLimited, 429},
		500: {protocol.CodeAIUpstreamUnavailable, 502}, 502: {protocol.CodeAIUpstreamUnavailable, 502},
		503: {protocol.CodeAIUpstreamUnavailable, 502}, 504: {protocol.CodeAIUpstreamUnavailable, 502},
	}
	for s := 100; s < 600; s++ {
		code := codeForStatus(s)
		m := MapError(&UpstreamError{Status: s, Code: code})
		if !code.Valid() || m.Code != code || m.Message == "" {
			t.Fatalf("status %d: code %q mapping %+v", s, code, m)
		}
		if w, ok := explicit[s]; ok && (code != w[0] || m.HTTPStatus != w[1]) {
			t.Errorf("status %d: %v/%d, want %v", s, code, m.HTTPStatus, w)
		}
	}
}

func TestErrorMappingTotalAndRegistered(t *testing.T) {
	for _, c := range MapErrorCodes() {
		if !c.Valid() {
			t.Errorf("%q is not in the protocol registry", c)
		}
	}
	for _, err := range []error{nil, errors.New("boom http://x?key=1"), fmt.Errorf("w: %w", context.Canceled), context.DeadlineExceeded, ErrURLRejected, ErrClientClosed, ErrInvalidRequest} {
		m := MapError(err)
		if !m.Code.Valid() || strings.Contains(m.Message, "boom") {
			t.Errorf("%v -> %+v", err, m)
		}
	}
	if m := MapError(errors.New("x")); m.Code != protocol.CodeInternal || m.HTTPStatus != 500 {
		t.Errorf("unknown error: %+v", m)
	}
	if m := MapError(&UpstreamError{Code: "bogus.code"}); m.Code != protocol.CodeInternal {
		t.Errorf("unregistered code: %+v", m)
	}
}

func TestErrorMappingMessagesAreFixed(t *testing.T) {
	a := MapError(&UpstreamError{Code: protocol.CodeAIUpstreamRejected, Message: "model gpt-x does not exist"})
	b := MapError(&UpstreamError{Code: protocol.CodeAIUpstreamRejected, Message: "something else"})
	if a.Message != b.Message || strings.Contains(a.Message, "gpt-x") {
		t.Fatalf("%+v %+v", a, b)
	}
}

func TestErrorMappingRetryAfterClamp(t *testing.T) {
	for in, want := range map[time.Duration]time.Duration{0: 0, 200 * time.Millisecond: time.Second, 90 * time.Second: 90 * time.Second, 7200 * time.Second: 3600 * time.Second} {
		if got := MapError(&UpstreamError{Code: protocol.CodeAIUpstreamRateLimited, RetryAfter: in}).RetryAfter; got != want {
			t.Errorf("%v -> %v", in, got)
		}
	}
	if MapError(&UpstreamError{Code: protocol.CodeAIUpstreamUnavailable, RetryAfter: time.Minute}).RetryAfter != 0 {
		t.Error("Retry-After propagated for a non-429")
	}
}

func TestErrorMappingContentFilter(t *testing.T) {
	srv := aitest.New(t)
	c, _, _ := t02aiNewClient(t, srv)
	srv.Script(aitest.Chat, aitest.JSONErrorCode(400, "content_filter", "blocked"))
	_, err := c.Chat(context.Background(), t02aiChatReq(false))
	if m := MapError(err); m.Code != protocol.CodeAIContentRejected || m.HTTPStatus != 422 {
		t.Fatalf("%+v", m)
	}
	srv.Script(aitest.Chat, aitest.Status(200, `{"choices":[{"message":{"content":""},"finish_reason":"content_filter"}]}`))
	_, err = c.Chat(context.Background(), t02aiChatReq(false))
	if MapError(err).Code != protocol.CodeAIContentRejected {
		t.Fatalf("finish_reason: %v", err)
	}
}

func TestErrorMappingTransportClasses(t *testing.T) {
	tests := []struct {
		name   string
		err    error
		code   protocol.ErrorCode
		reason string
		status int
	}{
		{"dns", &net.DNSError{Err: "no such host", Name: "x"}, protocol.CodeAIUpstreamUnavailable, ReasonDNS, 502},
		{"refused", &net.OpError{Op: "dial", Err: syscall.ECONNREFUSED}, protocol.CodeAIUpstreamUnavailable, ReasonRefused, 502},
		{"tls", x509.UnknownAuthorityError{}, protocol.CodeAIUpstreamUnavailable, ReasonTLS, 502},
		{"dial timeout", &net.OpError{Op: "dial", Err: timeoutErr{}}, protocol.CodeAIUpstreamUnavailable, ReasonConnectTimeout, 502},
		{"header timeout", timeoutErr{}, protocol.CodeAIUpstreamTimeout, ReasonHeader, 504},
		{"ssrf", fmt.Errorf("dial: %w", ErrURLRejected), protocol.CodeAIBYOKURLRejected, ReasonSSRF, 400},
		{"other", errors.New("weird"), protocol.CodeAIUpstreamUnavailable, ReasonNetwork, 502},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			rt := t02aiRT(func(*http.Request) (*http.Response, error) { return nil, tc.err })
			c, err := NewClient(ClientConfig{ID: "p", BaseURL: "http://x.invalid/v1", Transport: rt, Clock: newT02aiClock()})
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			_, err = c.Models(context.Background())
			var ue *UpstreamError
			if !errors.As(err, &ue) || ue.Code != tc.code || ue.Reason != tc.reason || MapError(err).HTTPStatus != tc.status {
				t.Fatalf("err = %#v", err)
			}
		})
	}
}

type timeoutErr struct{}

func (timeoutErr) Error() string   { return "timeout" }
func (timeoutErr) Timeout() bool   { return true }
func (timeoutErr) Temporary() bool { return true }
