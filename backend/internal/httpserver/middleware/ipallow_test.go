package middleware

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestIPAllow(t *testing.T) {
	ra, err := RealIP([]string{"10.0.0.0/8"})
	if err != nil {
		t.Fatal(err)
	}
	ia, err := IPAllow([]string{"192.0.2.0/24", "2001:db8::1", "::ffff:198.51.100.7"})
	if err != nil {
		t.Fatal(err)
	}
	h := ra(ia(t05OK()))
	cases := []struct {
		name, addr string
		xff        string
		want       int
	}{
		{"listed v4", "192.0.2.9:5", "", 200},
		{"unlisted", "203.0.113.1:5", "", 403},
		{"listed v6", "[2001:db8::1]:5", "", 200},
		{"mapped peer matches v4 entry", "[::ffff:192.0.2.9]:5", "", 200},
		{"mapped entry matches v4 peer", "198.51.100.7:5", "", 200},
		{"spoofed xff from untrusted ignored", "203.0.113.1:5", "192.0.2.9", 403},
		{"behind proxy uses real ip", "10.0.0.1:5", "192.0.2.9", 200},
		{"behind proxy unlisted client", "10.0.0.1:5", "203.0.113.1", 403},
		{"degraded proxy refused", "10.0.0.1:5", "", 403},
	}
	for _, c := range cases {
		req := httptest.NewRequest("GET", "/ws", nil)
		req.RemoteAddr = c.addr
		if c.xff != "" {
			req.Header.Set("X-Forwarded-For", c.xff)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != c.want {
			t.Errorf("%s: %d, want %d", c.name, rec.Code, c.want)
		}
		if c.want == 403 && !strings.Contains(rec.Body.String(), `"code":"auth.forbidden"`) {
			t.Errorf("%s: body %q", c.name, rec.Body.String())
		}
	}
	t.Run("degraded even if the proxy is listed", func(t *testing.T) {
		ia, _ := IPAllow([]string{"10.0.0.0/8"})
		req := httptest.NewRequest("GET", "/", nil)
		req.RemoteAddr = "10.0.0.1:5"
		rec := httptest.NewRecorder()
		ra(ia(t05OK())).ServeHTTP(rec, req)
		if rec.Code != 403 {
			t.Errorf("code %d", rec.Code)
		}
	})
	t.Run("without RealIP refused", func(t *testing.T) {
		rec := t05Do(ia(t05OK()), "GET", "/", nil)
		if rec.Code != 403 {
			t.Errorf("code %d", rec.Code)
		}
	})
	t.Run("empty disabled", func(t *testing.T) {
		ia, err := IPAllow(nil)
		if rec := t05Do(t05Must(t, ia, err)(t05OK()), "GET", "/", nil); rec.Code != 200 {
			t.Errorf("code %d", rec.Code)
		}
	})
	t.Run("bad entry", func(t *testing.T) {
		if _, err := IPAllow([]string{"x"}); err == nil {
			t.Error("accepted")
		}
	})
}
