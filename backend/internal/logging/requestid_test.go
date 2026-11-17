package logging

import (
	"bytes"
	"net/http/httptest"
	"regexp"
	"testing"
	"time"
)

func TestNewID(t *testing.T) {
	re := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	seen := map[string]bool{}
	for range 100 {
		id := NewID()
		if !re.MatchString(id) || seen[id] {
			t.Fatalf("bad or duplicate id %q", id)
		}
		seen[id] = true
	}
	got, err := NewIDAt(time.UnixMilli(0x0193a1f2aa01), bytes.NewReader(bytes.Repeat([]byte{0xff}, 10)))
	if err != nil || got != "0193a1f2-aa01-7fff-bfff-ffffffffffff" {
		t.Fatalf("NewIDAt = %q, %v", got, err)
	}
}

func TestIsLegacyAPIPath(t *testing.T) {
	for p, want := range map[string]bool{
		"/api/v1/stats": true, "/api/v1/token": true, "/api/v1/meetings": true, "/api/v1/meeting": true,
		"/api/v1/join": true, "/api/v1/activeRooms": true,
		"/api/v1/ai/providers": false, "/api/v1/stats/": false, "/api/v1/Stats": false, "/api/v2/stats": false, "": false,
	} {
		if IsLegacyAPIPath(p) != want {
			t.Errorf("IsLegacyAPIPath(%q) = %v", p, !want)
		}
	}
}

func TestIsLegacyAPIRequest(t *testing.T) {
	for target, want := range map[string]bool{
		"/api/v1/stats": true, "/api/v1/activeRooms": true, "/api%2Fv1/stats": false,
		"/api/v1/%73tats": false, "/api/v1/ai/providers": false, "/api/v1/stats/": false,
	} {
		r := httptest.NewRequest("GET", target, nil)
		if IsLegacyAPIRequest(r) != want {
			t.Errorf("IsLegacyAPIRequest(%q) = %v", target, !want)
		}
	}
}
