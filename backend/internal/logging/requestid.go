package logging

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"strconv"
	"sync/atomic"
	"time"
)

// fallbackSeq numbers ids when the system random source fails (it does not on
// Go 1.24+, where crypto/rand.Read cannot return an error); ids stay unique.
var fallbackSeq atomic.Uint64

// NewID returns a UUIDv7 (RFC 9562): 48 bits of Unix milliseconds, then random
// bits, so that ids sort by creation time. It is the id of HTTP requests
// (X-Request-Id) and of WebSocket connections (conn_id); it lives here because
// signaling cannot import httpserver.
func NewID() string {
	id, err := NewIDAt(time.Now(), rand.Reader)
	if err != nil {
		return "00000000-0000-7000-8000-" + fmt.Sprintf("%012s", strconv.FormatUint(fallbackSeq.Add(1), 16))
	}
	return id
}

// NewIDAt is NewID with an explicit clock and random source (tests).
func NewIDAt(now time.Time, rnd io.Reader) (string, error) {
	var b [16]byte
	ms := uint64(now.UnixMilli()) // #nosec G115 -- the clock is after 1970
	b[0], b[1], b[2], b[3], b[4], b[5] = byte(ms>>40), byte(ms>>32), byte(ms>>24), byte(ms>>16), byte(ms>>8), byte(ms)
	if _, err := io.ReadFull(rnd, b[6:]); err != nil {
		return "", fmt.Errorf("uuidv7: random source: %w", err)
	}
	b[6] = b[6]&0x0f | 0x70 // version 7
	b[8] = b[8]&0x3f | 0x80 // variant 10
	var out [36]byte
	hex.Encode(out[0:8], b[0:4])
	out[8] = '-'
	hex.Encode(out[9:13], b[4:6])
	out[13] = '-'
	hex.Encode(out[14:18], b[6:8])
	out[18] = '-'
	hex.Encode(out[19:23], b[8:10])
	out[23] = '-'
	hex.Encode(out[24:36], b[10:16])
	return string(out[:]), nil
}
