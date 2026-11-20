//go:build integration

package turn

// TestCoturnAllocation runs the credentials of this package against a real coturn (the `coturn` service of
// docker/docker-compose.yml) through a minimal TURN client written for the purpose: RFC 5766 Allocate, Refresh and
// CreatePermission over UDP with the long-term credential mechanism of RFC 5389 (key = MD5(user:realm:password),
// MESSAGE-INTEGRITY = HMAC-SHA1). The client verifies the MESSAGE-INTEGRITY of every success response, so a coturn that
// answers without knowing the secret cannot pass. It is a test client, not production code: the server never speaks TURN.
//
//	AEDES_TEST_TURN_ADDR=127.0.0.1:3478 AEDES_TEST_TURN_SECRET=<TURN_SECRET of the stack> \
//	  go -C backend test -tags integration -run TestCoturnAllocation ./internal/turn/...
//
// Without AEDES_TEST_TURN_ADDR the test is skipped. AEDES_TEST_TURN_USER_QUOTA (default 16, the value of
// docker/coturn/turnserver.conf) is the per-user allocation quota the quota case probes.

import (
	"bytes"
	"crypto/hmac"
	"crypto/md5" // #nosec G501 -- the long-term credential key of RFC 5389 is MD5(user:realm:password)
	"crypto/rand"
	"crypto/sha1" // #nosec G505 -- MESSAGE-INTEGRITY of RFC 5389 is HMAC-SHA1
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

const (
	coturnEnvAddr      = "AEDES_TEST_TURN_ADDR"
	coturnEnvSecret    = "AEDES_TEST_TURN_SECRET"
	coturnEnvUserQuota = "AEDES_TEST_TURN_USER_QUOTA"

	coturnCookie = 0x2112A442

	coturnAllocate         uint16 = 0x0003
	coturnRefresh          uint16 = 0x0004
	coturnCreatePermission uint16 = 0x0008
	coturnSuccessClass     uint16 = 0x0100
	coturnErrorClass       uint16 = 0x0110
	coturnClassMask        uint16 = 0x0110

	coturnAttrUsername                uint16 = 0x0006
	coturnAttrIntegrity               uint16 = 0x0008
	coturnAttrErrorCode               uint16 = 0x0009
	coturnAttrLifetime                uint16 = 0x000D
	coturnAttrXorPeer                 uint16 = 0x0012
	coturnAttrRealm                   uint16 = 0x0014
	coturnAttrNonce                   uint16 = 0x0015
	coturnAttrXorRelayed              uint16 = 0x0016
	coturnAttrRequestedTrans          uint16 = 0x0019
	coturnAttrRequestedFamily         uint16 = 0x0017
	coturnErrUnauthorized                    = 401
	coturnErrForbidden                       = 403
	coturnErrAllocationQuotaHit              = 486
	coturnErrAllocationMismatch              = 437
	coturnErrAddressFamilyUnsupported        = 440
	coturnErrInsufficientCapacity            = 508
)

type coturnAttr struct {
	typ uint16
	val []byte
}

type coturnMsg struct {
	typ   uint16
	txid  [12]byte
	attrs []coturnAttr
	raw   []byte
	miOff int // offset of the MESSAGE-INTEGRITY attribute header in raw, -1 when absent
}

func (m *coturnMsg) attr(typ uint16) ([]byte, bool) {
	for _, a := range m.attrs {
		if a.typ == typ {
			return a.val, true
		}
	}
	return nil, false
}

// errorCode returns the code of an error response (0 for a success response).
func (m *coturnMsg) errorCode() int {
	v, ok := m.attr(coturnAttrErrorCode)
	if !ok || len(v) < 4 {
		return 0
	}
	return int(v[2]&7)*100 + int(v[3])
}

// verify checks MESSAGE-INTEGRITY with the length field rewritten as if the message ended right after the attribute
// (RFC 5389 15.4), which is how coturn computes it when it adds a FINGERPRINT afterwards.
func (m *coturnMsg) verify(key []byte) bool {
	if m.miOff < 0 {
		return false
	}
	v, _ := m.attr(coturnAttrIntegrity)
	signed := append([]byte(nil), m.raw[:m.miOff]...)
	binary.BigEndian.PutUint16(signed[2:], uint16(m.miOff-20+24)) // #nosec G115 -- bounded by a UDP datagram
	mac := hmac.New(sha1.New, key)                                // #nosec G401 -- RFC 5389
	_, _ = mac.Write(signed)
	return hmac.Equal(mac.Sum(nil), v)
}

func coturnPad(n int) int { return (n + 3) &^ 3 }

func coturnHeader(typ uint16, length int, txid [12]byte) []byte {
	h := make([]byte, 20)
	binary.BigEndian.PutUint16(h[0:], typ)
	binary.BigEndian.PutUint16(h[2:], uint16(length)) // #nosec G115 -- a handful of short attributes
	binary.BigEndian.PutUint32(h[4:], coturnCookie)
	copy(h[8:], txid[:])
	return h
}

func coturnAppendAttr(b []byte, a coturnAttr) []byte {
	var h [4]byte
	binary.BigEndian.PutUint16(h[0:], a.typ)
	binary.BigEndian.PutUint16(h[2:], uint16(len(a.val))) // #nosec G115 -- a handful of short attributes
	b = append(b, h[:]...)
	b = append(b, a.val...)
	return append(b, make([]byte, coturnPad(len(a.val))-len(a.val))...)
}

// coturnEncode builds a message; with a key it appends MESSAGE-INTEGRITY (the header length already counts it).
func coturnEncode(typ uint16, txid [12]byte, attrs []coturnAttr, key []byte) []byte {
	var body []byte
	for _, a := range attrs {
		body = coturnAppendAttr(body, a)
	}
	if key != nil {
		mac := hmac.New(sha1.New, key) // #nosec G401 -- RFC 5389
		_, _ = mac.Write(coturnHeader(typ, len(body)+24, txid))
		_, _ = mac.Write(body)
		body = coturnAppendAttr(body, coturnAttr{coturnAttrIntegrity, mac.Sum(nil)})
	}
	return append(coturnHeader(typ, len(body), txid), body...)
}

func coturnParse(b []byte) (*coturnMsg, error) {
	if len(b) < 20 || binary.BigEndian.Uint32(b[4:]) != coturnCookie {
		return nil, errors.New("not a STUN message")
	}
	if int(binary.BigEndian.Uint16(b[2:])) != len(b)-20 {
		return nil, errors.New("STUN length does not match the datagram")
	}
	m := &coturnMsg{typ: binary.BigEndian.Uint16(b[0:]), raw: b, miOff: -1}
	copy(m.txid[:], b[8:20])
	for off := 20; off < len(b); {
		if off+4 > len(b) {
			return nil, errors.New("truncated attribute header")
		}
		typ, l := binary.BigEndian.Uint16(b[off:]), int(binary.BigEndian.Uint16(b[off+2:]))
		if off+4+l > len(b) {
			return nil, errors.New("truncated attribute")
		}
		if typ == coturnAttrIntegrity {
			m.miOff = off
		}
		m.attrs = append(m.attrs, coturnAttr{typ, b[off+4 : off+4+l]})
		off += 4 + coturnPad(l)
	}
	return m, nil
}

func coturnXorAddr(txid [12]byte, ap netip.AddrPort) []byte {
	mask := make([]byte, 16)
	binary.BigEndian.PutUint32(mask, coturnCookie)
	copy(mask[4:], txid[:])
	a := ap.Addr().AsSlice() // an IPv4-mapped IPv6 address stays a 16-byte IPv6 peer
	v := make([]byte, 4+len(a))
	v[1] = 1
	if len(a) == 16 {
		v[1] = 2
	}
	binary.BigEndian.PutUint16(v[2:], ap.Port()^(coturnCookie>>16))
	for i := range a {
		v[4+i] = a[i] ^ mask[i]
	}
	return v
}

func coturnDecodeXorAddr(txid [12]byte, v []byte) (netip.AddrPort, error) {
	if len(v) < 8 {
		return netip.AddrPort{}, errors.New("short XOR address")
	}
	mask := make([]byte, 16)
	binary.BigEndian.PutUint32(mask, coturnCookie)
	copy(mask[4:], txid[:])
	a := append([]byte(nil), v[4:]...)
	for i := range a {
		a[i] ^= mask[i]
	}
	addr, ok := netip.AddrFromSlice(a)
	if !ok {
		return netip.AddrPort{}, errors.New("bad XOR address length")
	}
	return netip.AddrPortFrom(addr, binary.BigEndian.Uint16(v[2:])^(coturnCookie>>16)), nil
}

// coturnClient is one UDP socket (one 5-tuple, hence one allocation) speaking to coturn.
type coturnClient struct {
	t     *testing.T
	conn  net.Conn
	realm string
	nonce string
	user  string
	key   []byte
}

func coturnDial(t *testing.T, addr string) *coturnClient {
	t.Helper()
	conn, err := net.Dial("udp", addr)
	if err != nil {
		t.Fatalf("dial %s: %v", addr, err)
	}
	c := &coturnClient{t: t, conn: conn}
	t.Cleanup(func() { _ = conn.Close() })
	return c
}

// exchange sends a request and returns the answer with the same transaction id, retransmitting a few times (UDP, and
// Docker Desktop forwards it through a userland proxy).
func (c *coturnClient) exchange(typ uint16, attrs []coturnAttr, key []byte) *coturnMsg {
	c.t.Helper()
	return c.exchangeTx(typ, c.newTxID(), attrs, key)
}

func (c *coturnClient) newTxID() [12]byte {
	var txid [12]byte
	if _, err := rand.Read(txid[:]); err != nil {
		c.t.Fatalf("txid: %v", err)
	}
	return txid
}

func (c *coturnClient) exchangeTx(typ uint16, txid [12]byte, attrs []coturnAttr, key []byte) *coturnMsg {
	c.t.Helper()
	req := coturnEncode(typ, txid, attrs, key)
	buf := make([]byte, 2048)
	for try := 0; try < 3; try++ {
		if _, err := c.conn.Write(req); err != nil {
			c.t.Fatalf("write: %v", err)
		}
		deadline := time.Now().Add(2 * time.Second)
		for {
			_ = c.conn.SetReadDeadline(deadline)
			n, err := c.conn.Read(buf)
			if err != nil {
				break // timeout: retransmit
			}
			m, perr := coturnParse(append([]byte(nil), buf[:n]...))
			if perr == nil && m.txid == txid {
				return m
			}
		}
	}
	c.t.Fatalf("no answer from coturn to request %#04x", typ)
	return nil
}

// challenge sends an unauthenticated Allocate and keeps the REALM and NONCE of the 401 answer.
func (c *coturnClient) challenge() *coturnMsg {
	c.t.Helper()
	m := c.exchange(coturnAllocate, []coturnAttr{{coturnAttrRequestedTrans, []byte{17, 0, 0, 0}}}, nil)
	if realm, ok := m.attr(coturnAttrRealm); ok {
		c.realm = string(realm)
	}
	if nonce, ok := m.attr(coturnAttrNonce); ok {
		c.nonce = string(nonce)
	}
	return m
}

// login derives the long-term key from the credential: MD5(username:realm:password).
func (c *coturnClient) login(username, password string) {
	c.user = username
	sum := md5.Sum([]byte(username + ":" + c.realm + ":" + password)) // #nosec G401 -- RFC 5389 long-term key
	c.key = sum[:]
}

func (c *coturnClient) authed(typ uint16, extra ...coturnAttr) *coturnMsg {
	c.t.Helper()
	return c.authedTx(typ, c.newTxID(), extra...)
}

func (c *coturnClient) authedTx(typ uint16, txid [12]byte, extra ...coturnAttr) *coturnMsg {
	c.t.Helper()
	attrs := append(extra,
		coturnAttr{coturnAttrUsername, []byte(c.user)},
		coturnAttr{coturnAttrRealm, []byte(c.realm)},
		coturnAttr{coturnAttrNonce, []byte(c.nonce)})
	return c.exchangeTx(typ, txid, attrs, c.key)
}

// permit asks for a permission towards peer; the XOR-PEER-ADDRESS of an IPv6 peer depends on the transaction id.
func (c *coturnClient) permit(peer string) *coturnMsg {
	c.t.Helper()
	txid := c.newTxID()
	return c.authedTx(coturnCreatePermission, txid,
		coturnAttr{coturnAttrXorPeer, coturnXorAddr(txid, netip.MustParseAddrPort(peer))})
}

// allocate is the second Allocate; it returns the answer and, on success, the verified relayed address.
func (c *coturnClient) allocate() (*coturnMsg, netip.AddrPort) {
	c.t.Helper()
	return c.allocateWith()
}

// allocateWith is allocate with extra attributes (REQUESTED-ADDRESS-FAMILY of RFC 6156 for an IPv6 relay).
func (c *coturnClient) allocateWith(extra ...coturnAttr) (*coturnMsg, netip.AddrPort) {
	c.t.Helper()
	var m *coturnMsg
	// 508 is the relay port range still being recycled after a previous run (see session): ask again shortly.
	for try := 0; try < 20; try++ {
		m = c.authed(coturnAllocate, append([]coturnAttr{{coturnAttrRequestedTrans, []byte{17, 0, 0, 0}}}, extra...)...)
		if m.errorCode() != coturnErrInsufficientCapacity {
			break
		}
		time.Sleep(250 * time.Millisecond)
	}
	if m.typ != coturnAllocate|coturnSuccessClass {
		return m, netip.AddrPort{}
	}
	if !m.verify(c.key) {
		c.t.Fatalf("the Allocate success carries a MESSAGE-INTEGRITY that does not verify: coturn did not use the shared secret")
	}
	v, ok := m.attr(coturnAttrXorRelayed)
	if !ok {
		c.t.Fatalf("Allocate success without XOR-RELAYED-ADDRESS")
	}
	relayed, err := coturnDecodeXorAddr(m.txid, v)
	if err != nil {
		c.t.Fatalf("XOR-RELAYED-ADDRESS: %v", err)
	}
	return m, relayed
}

// release frees the allocation (Refresh with LIFETIME 0) so that a test never leaves quota behind.
func (c *coturnClient) release() {
	c.t.Helper()
	c.authed(coturnRefresh, coturnAttr{coturnAttrLifetime, []byte{0, 0, 0, 0}})
}

func coturnLifetime(m *coturnMsg) time.Duration {
	v, ok := m.attr(coturnAttrLifetime)
	if !ok || len(v) != 4 {
		return 0
	}
	return time.Duration(binary.BigEndian.Uint32(v)) * time.Second
}

func coturnWant(t *testing.T, what string, m *coturnMsg, wantSuccess bool, wantCode int) {
	t.Helper()
	if wantSuccess {
		if m.typ&coturnClassMask != coturnSuccessClass || m.errorCode() != 0 {
			t.Fatalf("%s: want a success response, got type %#04x error %d", what, m.typ, m.errorCode())
		}
		return
	}
	if m.typ&coturnClassMask != coturnErrorClass || m.errorCode() != wantCode {
		t.Fatalf("%s: want error %d, got type %#04x error %d", what, wantCode, m.typ, m.errorCode())
	}
}

func TestCoturnAllocation(t *testing.T) {
	addr := os.Getenv(coturnEnvAddr)
	if addr == "" {
		t.Skipf("%s is not set: start the coturn service of docker/docker-compose.yml and point it at its UDP address", coturnEnvAddr)
	}
	secret := config.Secret(os.Getenv(coturnEnvSecret))
	if !secret.IsSet() {
		t.Fatalf("%s must carry the TURN_SECRET of the stack", coturnEnvSecret)
	}
	userQuota := 16
	if v := os.Getenv(coturnEnvUserQuota); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			t.Fatalf("%s: %q", coturnEnvUserQuota, v)
		}
		userQuota = n
	}
	id := func(name string) string { return fmt.Sprintf("%s-%d", name, time.Now().UnixNano()) }

	// session returns a client already challenged and logged in with the credential minted by this package. coturn
	// releases a deleted allocation (its 5-tuple and its relay port) a little later: a new socket that meets a stale
	// 5-tuple (437) is replaced, so that running the test twice in a row stays reliable.
	session := func(t *testing.T, username, password string) *coturnClient {
		t.Helper()
		for try := 0; ; try++ {
			c := coturnDial(t, addr)
			m := c.challenge()
			if m.errorCode() == coturnErrAllocationMismatch && try < 20 {
				_ = c.conn.Close()
				time.Sleep(100 * time.Millisecond)
				continue
			}
			coturnWant(t, "challenge", m, false, coturnErrUnauthorized)
			c.login(username, password)
			return c
		}
	}
	minted := func(name string, ttl time.Duration) (string, string) {
		u := Username(time.Now().Add(ttl), id(name))
		return u, Password(secret, u)
	}

	t.Run("unauthenticated Allocate is challenged with a realm and a nonce", func(t *testing.T) {
		c := coturnDial(t, addr)
		coturnWant(t, "Allocate", c.challenge(), false, coturnErrUnauthorized)
		if c.realm == "" || c.nonce == "" {
			t.Fatalf("401 without REALM/NONCE: realm=%q nonce=%q", c.realm, c.nonce)
		}
	})

	t.Run("minted credentials open an allocation", func(t *testing.T) {
		user, pass := minted("alice", time.Hour)
		c := session(t, user, pass)
		m, relayed := c.allocate()
		coturnWant(t, "Allocate", m, true, 0)
		if !relayed.IsValid() || relayed.Port() == 0 || relayed.Addr().IsUnspecified() {
			t.Fatalf("relayed address %v", relayed)
		}
		if lt := coturnLifetime(m); lt <= 0 || lt > time.Hour {
			t.Fatalf("allocation lifetime %v, want within (0, 1h]", lt)
		}
		// A public peer is allowed.
		coturnWant(t, "CreatePermission to a public peer", c.permit("8.8.8.8:0"), true, 0)
		c.release()
	})

	t.Run("credentials that Aedes would not have minted are refused", func(t *testing.T) {
		goodUser, goodPass := minted("bob", time.Hour)
		expiredUser, expiredPass := minted("carol", -time.Hour)
		otherSecretUser := Username(time.Now().Add(time.Hour), id("dave"))
		tamperedUser, _ := minted("erin", time.Hour)
		cases := []struct{ name, user, pass string }{
			{"signed with another secret", otherSecretUser, Password(config.Secret("another-secret-0123456789abcdef012345"), otherSecretUser)},
			{"expired", expiredUser, expiredPass},
			{"username changed after signing", tamperedUser, goodPass},
			{"empty password", goodUser, ""},
			{"password of someone else", goodUser, Password(secret, tamperedUser)},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				c := session(t, tc.user, tc.pass)
				m, _ := c.allocate()
				coturnWant(t, "Allocate", m, false, coturnErrUnauthorized)
			})
		}
	})

	t.Run("peers on private, loopback, link-local and multicast addresses are denied", func(t *testing.T) {
		user, pass := minted("frank", time.Hour)
		c := session(t, user, pass)
		m, _ := c.allocate()
		coturnWant(t, "Allocate", m, true, 0)
		defer c.release()
		for _, peer := range []string{
			"10.1.2.3:4000", "172.16.0.1:4000", "172.31.255.254:4000", "192.168.1.1:4000", "127.0.0.1:4000",
			"169.254.169.254:80", "100.64.0.1:4000", "0.0.0.0:4000", "224.0.0.1:4000",
		} {
			coturnWant(t, "CreatePermission to "+peer, c.permit(peer), false, coturnErrForbidden)
		}
	})

	t.Run("IPv6 peers that reach private or local networks are denied", func(t *testing.T) {
		user, pass := minted("heidi", time.Hour)
		c := session(t, user, pass)
		// An IPv6 peer needs an IPv6 relay (RFC 6156); a coturn without one answers 440 and the case does not apply.
		m, _ := c.allocateWith(coturnAttr{coturnAttrRequestedFamily, []byte{2, 0, 0, 0}})
		if m.errorCode() == coturnErrAddressFamilyUnsupported {
			t.Skipf("this coturn has no IPv6 relay address (answer %d)", m.errorCode())
		}
		coturnWant(t, "IPv6 Allocate", m, true, 0)
		defer c.release()
		for _, peer := range []string{
			"[::1]:4000", "[fe80::1]:4000", "[fd00::1]:4000", "[::ffff:10.0.0.1]:4000", "[64:ff9b:1::a00:1]:4000",
			"[64:ff9b:1::a9fe:a9fe]:4000", "[2001:db8::1]:4000", "[100::1]:4000",
		} {
			coturnWant(t, "CreatePermission to "+peer, c.permit(peer), false, coturnErrForbidden)
		}
		// A global unicast address is allowed.
		coturnWant(t, "CreatePermission to a public IPv6 peer", c.permit("[2001:4860:4860::8888]:4000"), true, 0)
	})

	t.Run("one credential cannot exceed the per-user allocation quota", func(t *testing.T) {
		user, pass := minted("grace", time.Hour)
		var open []*coturnClient
		defer func() {
			for _, c := range open {
				c.release()
			}
		}()
		for i := 0; i < userQuota; i++ {
			c := session(t, user, pass)
			m, _ := c.allocate()
			coturnWant(t, fmt.Sprintf("allocation %d of %d", i+1, userQuota), m, true, 0)
			open = append(open, c)
		}
		over := session(t, user, pass)
		m, _ := over.allocate()
		coturnWant(t, "allocation over the quota", m, false, coturnErrAllocationQuotaHit)
	})
}

// The helpers must at least agree with the RFC 5769 section 2.2 sample request (a Binding request is not MESSAGE-INTEGRITY
// protected, so this covers framing and the XOR address codec; the integrity path is proven by the success responses
// that TestCoturnAllocation verifies against a real server).
func TestCoturnClientCodec(t *testing.T) {
	txid := [12]byte{0xb7, 0xe7, 0xa7, 0x01, 0xbc, 0x34, 0xd6, 0x86, 0xfa, 0x87, 0xdf, 0xae}
	// RFC 5769 section 2.2: XOR-MAPPED-ADDRESS of the sample IPv4 response is 192.0.2.1:32853.
	want := []byte{0x00, 0x01, 0xa1, 0x47, 0xe1, 0x12, 0xa6, 0x43}
	got := coturnXorAddr(txid, netip.MustParseAddrPort("192.0.2.1:32853"))
	if !bytes.Equal(got, want) {
		t.Fatalf("XOR address %x, want %x", got, want)
	}
	ap, err := coturnDecodeXorAddr(txid, want)
	if err != nil || ap.String() != "192.0.2.1:32853" {
		t.Fatalf("decode %v %v", ap, err)
	}
	// RFC 5769 section 2.3: the IPv6 sample, 2001:db8:1234:5678:11:2233:4455:6677 port 32853.
	want6 := []byte{0x00, 0x02, 0xa1, 0x47, 0x01, 0x13, 0xa9, 0xfa, 0xa5, 0xd3, 0xf1, 0x79, 0xbc, 0x25, 0xf4, 0xb5, 0xbe, 0xd2, 0xb9, 0xd9}
	if got := coturnXorAddr(txid, netip.MustParseAddrPort("[2001:db8:1234:5678:11:2233:4455:6677]:32853")); !bytes.Equal(got, want6) {
		t.Fatalf("XOR IPv6 address %x, want %x", got, want6)
	}
	// A message built with MESSAGE-INTEGRITY verifies with its key and with no other.
	key := []byte("0123456789abcdef")
	raw := coturnEncode(coturnAllocate, txid, []coturnAttr{{coturnAttrUsername, []byte("user")}}, key)
	m, err := coturnParse(raw)
	if err != nil || !m.verify(key) || m.verify([]byte("another key.....")) {
		t.Fatalf("integrity round trip: err=%v", err)
	}
	raw[len(raw)-1] ^= 1
	if m, err = coturnParse(raw); err != nil || m.verify(key) {
		t.Fatalf("a modified MESSAGE-INTEGRITY must not verify (err=%v)", err)
	}
}
