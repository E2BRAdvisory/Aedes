package logging

import (
	"io"
	"log/slog"
	"strings"
	"testing"
)

// BenchmarkRedactHandler logs the standard WS record ([01] 6.2, 8 attributes)
// through the bare JSON handler ("plain") and through the redacting one, with
// and without the privacy transforms. The target is about 5x "plain".
func BenchmarkRedactHandler(b *testing.B) {
	log := func(l *slog.Logger) {
		l.Info("ws message", "conn_id", "0190a3b2-7c1d-7e4f-8a9b-1c2d3e4f5a6b", "peer_id", "p_8f3a2b1c",
			"room_id", "board-meeting-2026", "type", "webrtc.offer", "msg_id", "0190a3b2-7c1d-7e4f-8a9b-1c2d3e4f5a6c",
			"remote_ip", "203.0.113.77:51234", "err_code", "room.full", "duration_ms", 1.25)
	}
	variants := []struct {
		name string
		h    slog.Handler
	}{
		{"plain", slog.NewJSONHandler(io.Discard, nil)},
		{"redact", NewRedactHandler(slog.NewJSONHandler(io.Discard, nil), RedactOptions{})},
		{"redact+privacy", NewRedactHandler(slog.NewJSONHandler(io.Discard, nil), RedactOptions{AnonymizeIP: true, HashRoomIDs: true})},
	}
	for _, v := range variants {
		b.Run(v.name, func(b *testing.B) {
			l := slog.New(v.h)
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				log(l)
			}
		})
	}
}

func BenchmarkScrubString(b *testing.B) {
	cases := []struct{ name, in string }{
		{"innocuous", "webrtc.offer relayed to peer in room"},
		{"secrets", "dial postgres://app:hunter2@db:5432/x failed: Authorization: Bearer abc.def password=hunter2 /ws?t=tick"},
		{"1MiB innocuous", strings.Repeat("a quiet log line without anything special. ", (1<<20)/44)},
		{"1MiB secrets", strings.Repeat("password=hunter2 https://a:b@h/ Bearer abc ", (1<<20)/42)},
	}
	for _, c := range cases {
		b.Run(c.name, func(b *testing.B) {
			b.ReportAllocs()
			b.SetBytes(int64(len(c.in)))
			for i := 0; i < b.N; i++ {
				_ = ScrubString(c.in)
			}
		})
	}
}
