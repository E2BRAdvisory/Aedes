package middleware

import (
	"errors"
	"io"
	"net/http"
	"os"
	"time"
)

// BodyReadDeadline bounds how long a client may take to deliver the body of a request:
// the read deadline of the connection is set to now+d when the handler starts, and lifted as
// soon as the body has been read to its end, so that nothing after the body (the
// connection watcher of net/http, a long response) is ever cut by it. A client that trickles
// the body (slowloris on a POST) gets a read error after d; the response then carries
// "Connection: close" and the connection is not reused.
//
// It applies to every request that carries a body, unless skip says otherwise (skip is for
// real long-lived exchanges only: an Upgrade header alone never exempts a request). A body
// the handler leaves unread (or only partly read) stays bounded too: the deadline then stays
// armed while net/http discards it after the response, and on expiry the connection is closed.
// A small body already received is discarded from the buffer and never waits. A ResponseWriter without deadline
// support (httptest recorders) is passed through.
//
// Unlike http.Server.ReadTimeout it never touches the write side and never ends a response.
func BodyReadDeadline(d time.Duration, skip func(*http.Request) bool) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		if d <= 0 {
			return next
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Body == nil || r.Body == http.NoBody || (skip != nil && skip(r)) {
				next.ServeHTTP(w, r)
				return
			}
			rc := http.NewResponseController(w)
			if err := rc.SetReadDeadline(time.Now().Add(d)); err != nil {
				next.ServeHTTP(w, r) // no deadline support on this writer
				return
			}
			r.Body = &deadlineBody{rc: rc, w: w, ReadCloser: r.Body}
			// The deadline is deliberately NOT lifted when the handler returns: a body the handler
			// never read is discarded by net/http after the response, and that discard must stay
			// bounded (on timeout net/http closes the connection). A body that was already
			// received is read from the buffer and never waits; net/http resets the deadline
			// for the next request on the connection.
			next.ServeHTTP(w, r)
		})
	}
}

// deadlineBody lifts the read deadline when the body has been read to its end, and marks the
// response "Connection: close" when the deadline was what ended it. In every other case
// (error, close before EOF) the deadline stays armed so that whatever net/http still has to
// discard after the response is bounded as well.
type deadlineBody struct {
	io.ReadCloser
	rc   *http.ResponseController
	w    http.ResponseWriter
	done bool
}

func (b *deadlineBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	switch {
	case errors.Is(err, io.EOF):
		b.lift()
	case errors.Is(err, os.ErrDeadlineExceeded):
		b.w.Header().Set("Connection", "close")
	}
	return n, err
}

func (b *deadlineBody) lift() {
	if !b.done {
		b.done = true
		_ = b.rc.SetReadDeadline(time.Time{})
	}
}
