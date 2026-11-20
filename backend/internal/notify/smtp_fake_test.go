package notify

import (
	"bytes"
	"crypto/tls"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/textproto"
	"strings"
	"sync"
	"testing"
)

// smtpFake is an in-process SMTP server on loopback: just enough of RFC 5321 / 3207 / 4954
// to receive a message, with switches for STARTTLS, AUTH PLAIN and refusals. No external
// network is involved.
type smtpFake struct {
	ln net.Listener

	// configuration (set before the first connection)
	TLS         *tls.Config // non-nil: STARTTLS is advertised
	Implicit    bool        // the listener speaks TLS from the first byte (port 465 style)
	AuthUser    string      // non-empty: AUTH PLAIN is advertised and checked
	AuthPass    string
	RejectRcpt  map[string]string // address -> full reply line, e.g. "550 no such user"
	Greeting    string            // default "220 fake ESMTP"
	DataReply   string            // default "250 queued"
	DisableAuth bool              // do not advertise AUTH even when credentials are configured

	mu    sync.Mutex
	conns int
	msgs  []smtpMsg
	cmds  []string // every command verb seen, in order (AUTH payloads are not recorded)
	auths []string // "user:pass" of every AUTH attempt
	wg    sync.WaitGroup
}

type smtpMsg struct {
	From  string
	Rcpt  []string
	Data  string
	OnTLS bool
}

func newSMTPFake(t *testing.T, mod func(*smtpFake)) *smtpFake {
	t.Helper()
	f := &smtpFake{}
	if mod != nil {
		mod(f)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	if f.Implicit {
		ln = tls.NewListener(ln, f.TLS)
	}
	f.ln = ln
	f.wg.Add(1)
	go func() {
		defer f.wg.Done()
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			f.mu.Lock()
			f.conns++
			f.mu.Unlock()
			f.wg.Add(1)
			go func() {
				defer f.wg.Done()
				defer func() { _ = c.Close() }()
				f.serve(c)
			}()
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		f.wg.Wait()
	})
	return f
}

func (f *smtpFake) Port() int { return f.ln.Addr().(*net.TCPAddr).Port }
func (f *smtpFake) Addr() string {
	return f.ln.Addr().String()
}

func (f *smtpFake) Msgs() []smtpMsg {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]smtpMsg(nil), f.msgs...)
}
func (f *smtpFake) Conns() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.conns
}
func (f *smtpFake) Auths() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.auths...)
}
func (f *smtpFake) Cmds() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.cmds...)
}

func (f *smtpFake) serve(raw net.Conn) {
	conn := raw
	tp := textproto.NewConn(conn)
	greet := f.Greeting
	if greet == "" {
		greet = "220 fake ESMTP"
	}
	_ = tp.PrintfLine("%s", greet)
	if strings.HasPrefix(greet, "4") || strings.HasPrefix(greet, "5") {
		return
	}
	onTLS := f.Implicit
	var from string
	var rcpt []string
	for {
		line, err := tp.ReadLine()
		if err != nil {
			return
		}
		verb := strings.ToUpper(line)
		if i := strings.IndexAny(verb, " :"); i > 0 {
			verb = verb[:i]
		}
		f.mu.Lock()
		f.cmds = append(f.cmds, verb)
		f.mu.Unlock()
		switch verb {
		case "EHLO", "HELO":
			_ = tp.PrintfLine("250-fake")
			if f.TLS != nil && !f.Implicit && !onTLS {
				_ = tp.PrintfLine("250-STARTTLS")
			}
			if f.AuthUser != "" && !f.DisableAuth {
				_ = tp.PrintfLine("250-AUTH PLAIN")
			}
			_ = tp.PrintfLine("250 8BITMIME")
		case "STARTTLS":
			_ = tp.PrintfLine("220 go ahead")
			tc := tls.Server(conn, f.TLS)
			if err := tc.Handshake(); err != nil {
				return
			}
			conn, onTLS = tc, true
			tp = textproto.NewConn(conn)
		case "AUTH":
			parts := strings.Fields(line)
			if len(parts) < 3 {
				_ = tp.PrintfLine("501 syntax")
				continue
			}
			dec, err := base64.StdEncoding.DecodeString(parts[2])
			if err != nil {
				_ = tp.PrintfLine("501 bad base64")
				continue
			}
			p := strings.Split(string(dec), "\x00")
			cred := ""
			if len(p) == 3 {
				cred = p[1] + ":" + p[2]
			}
			f.mu.Lock()
			f.auths = append(f.auths, cred)
			f.mu.Unlock()
			if cred == f.AuthUser+":"+f.AuthPass {
				_ = tp.PrintfLine("235 ok")
			} else {
				_ = tp.PrintfLine("535 bad credentials")
			}
		case "MAIL":
			from = between(line)
			rcpt = nil
			_ = tp.PrintfLine("250 ok")
		case "RCPT":
			addr := between(line)
			if reply, ok := f.RejectRcpt[addr]; ok {
				_ = tp.PrintfLine("%s", reply)
				continue
			}
			rcpt = append(rcpt, addr)
			_ = tp.PrintfLine("250 ok")
		case "DATA":
			_ = tp.PrintfLine("354 go")
			// DotReader hands the lines back with bare LF: restore the CRLF the client sent.
			var buf bytes.Buffer
			if _, err := io.Copy(&buf, tp.DotReader()); err != nil {
				return
			}
			f.mu.Lock()
			f.msgs = append(f.msgs, smtpMsg{From: from, Rcpt: append([]string(nil), rcpt...), Data: strings.ReplaceAll(buf.String(), "\n", "\r\n"), OnTLS: onTLS})
			f.mu.Unlock()
			reply := f.DataReply
			if reply == "" {
				reply = "250 queued"
			}
			_ = tp.PrintfLine("%s", reply)
		case "RSET", "NOOP":
			_ = tp.PrintfLine("250 ok")
		case "QUIT":
			_ = tp.PrintfLine("221 bye")
			return
		default:
			_ = tp.PrintfLine("502 not implemented")
		}
	}
}

// between returns the text between '<' and '>' of "MAIL FROM:<a@b>".
func between(line string) string {
	i, j := strings.IndexByte(line, '<'), strings.LastIndexByte(line, '>')
	if i < 0 || j < i {
		return fmt.Sprintf("?%s", line)
	}
	return line[i+1 : j]
}
