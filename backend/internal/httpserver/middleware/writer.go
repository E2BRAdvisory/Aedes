package middleware

import (
	"bufio"
	"net"
	"net/http"
)

// responseRecorder wraps a ResponseWriter to remember whether the header was
// written (the recover middleware must not write a second one), the status and
// the number of body bytes (the access log). It keeps the optional interfaces
// that the rest of the stack needs: Flush (SSE streaming, never buffered here),
// Hijack (WebSocket upgrade) and Unwrap (http.ResponseController).
type responseRecorder struct {
	http.ResponseWriter
	status int // 0 until the final header is written
	bytes  int64
	// expected is set by MarkExpectedStatus: the status is deliberate (maintenance), not a fault.
	expected bool
}

// MarkExpectedStatus tells AccessLog that the 5xx this response carries is a deliberate answer
// (server.maintenance) and not a server fault: the access line is logged at info instead of error
// (an error line would also become an error report). It is a no-op when w is not backed by the
// access-log recorder.
func MarkExpectedStatus(w http.ResponseWriter) {
	for {
		if rr, ok := w.(*responseRecorder); ok {
			rr.expected = true
			return
		}
		u, ok := w.(interface{ Unwrap() http.ResponseWriter })
		if !ok {
			return
		}
		w = u.Unwrap()
	}
}

// wrap returns w as a *responseRecorder, reusing it when an outer middleware
// has already wrapped it, so that every layer sees the same state.
func wrap(w http.ResponseWriter) *responseRecorder {
	if rr, ok := w.(*responseRecorder); ok {
		return rr
	}
	return &responseRecorder{ResponseWriter: w}
}

// started reports whether the status line has been sent (or the connection
// taken over), i.e. whether a new error response can no longer be written.
func (w *responseRecorder) started() bool { return w.status != 0 }

func (w *responseRecorder) WriteHeader(code int) {
	// 1xx informational headers (103 Early Hints) may precede the final one and
	// do not count; 101 is final (protocol switch).
	if code >= 100 && code < 200 && code != http.StatusSwitchingProtocols {
		w.ResponseWriter.WriteHeader(code)
		return
	}
	if w.status != 0 {
		return // net/http logs "superfluous WriteHeader"; do not forward it
	}
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}

func (w *responseRecorder) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	n, err := w.ResponseWriter.Write(b)
	w.bytes += int64(n)
	return n, err
}

// Flush forwards to the underlying writer when it supports it (SSE).
func (w *responseRecorder) Flush() { _ = w.FlushError() } // ErrNotSupported is not an error here

// FlushError is Flush with the error of the underlying writer (a dead client),
// which http.NewResponseController(w).Flush() uses in preference to Flush.
func (w *responseRecorder) FlushError() error {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return http.NewResponseController(w.ResponseWriter).Flush()
}

// Hijack hands the connection over (WebSocket). Once taken, the status is 101.
func (w *responseRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	c, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil && w.status == 0 {
		w.status = http.StatusSwitchingProtocols
	}
	return c, rw, err
}

// Unwrap lets http.NewResponseController reach the real writer.
func (w *responseRecorder) Unwrap() http.ResponseWriter { return w.ResponseWriter }
