package protocol

import (
	"go/ast"
	"go/parser"
	"go/token"
	"net"
	"net/netip"
	"os"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// Fix 7 of the spec review: nothing the server sends may carry a client install
// id, an IP address, a password or a hash of one. TestNoSecretsInOutbound enforces
// it in two independent ways.
//
//  1. Reflection. Every S to C root type registered with t02RegisterOutbound is
//     walked recursively (pointers, slices, arrays, maps, nested and embedded
//     structs). Any test file can register more roots from an init function:
//
//     func init() { t02RegisterOutbound(WbSnapshot{}, PollView{}) }
//
//  2. Source scan. Every struct type declared in a non-test file of this package
//     is checked, whatever its direction, unless it is listed in
//     t02ClientOnlyTypes. This covers the structs of other tasks without any
//     registration: a new payload struct that gains a clientUuid or ip field fails
//     here the day it is added. A client-only exemption needs a reason and is
//     itself checked: it must really contain a forbidden field, or it is stale.
//     Another test file adds one from an init function:
//     t02ClientOnlyTypes["TypeName"] = "why it only travels client to server".
//     A single field of an otherwise outbound struct is exempted in
//     t02FieldExemptions["Type.GoField"] = "why"; an exemption that no longer
//     matches a hit is stale and fails the scan. "ticket" and "token" are not
//     forbidden names: a ticket addressed to its one recipient is legitimate.

// t02ForbiddenKey reports why a field name (JSON key or Go name) is forbidden in a
// server to client struct, or "" when it is fine. Comparison ignores case, "_" and "-".
func t02ForbiddenKey(name string) string {
	n := strings.ToLower(strings.NewReplacer("_", "", "-", "").Replace(name))
	switch n {
	case "ip", "ipv4", "ipv6", "ipaddr", "ipaddress", "addr", "remoteaddr", "remoteaddress", "remoteip", "clientip", "xforwardedfor", "hash":
		return "IP address or hash"
	}
	switch {
	case strings.Contains(n, "clientuuid"):
		return "clientUuid"
	case strings.Contains(n, "password"), strings.Contains(n, "passwd"):
		return "password"
	case strings.Contains(n, "bcrypt"), strings.HasSuffix(n, "hash"):
		return "hash"
	case strings.Contains(n, "secret"), strings.Contains(n, "apikey"), strings.Contains(n, "privatekey"):
		return "secret or key"
	case strings.Contains(n, "clavis"):
		return "#clavis"
	}
	return ""
}

// t02ForbiddenTypes are the types that hold a network address. A field of one of
// them is forbidden whatever its (innocuous) name or tag.
var t02ForbiddenTypes = map[string]bool{
	"net/netip.Addr": true, "net/netip.AddrPort": true, "net/netip.Prefix": true,
	"net.IP": true, "net.IPNet": true, "net.IPAddr": true, "net.Addr": true, "net.TCPAddr": true, "net.UDPAddr": true,
}

var (
	t02OutboundRoots   []reflect.Type
	t02ClientOnlyTypes = map[string]string{
		"RoomJoin":          "carries clientUuid and the room password from the client to the hub",
		"RoomLock":          "carries the new room password from a presenter to the hub",
		"RoomPasswordCheck": "carries a password probe from the client to the hub",
	}
	// t02FieldExemptions maps "Type.GoField" to the reason a forbidden field is fine.
	// None is needed by this task; other tasks add theirs from an init function.
	t02FieldExemptions = map[string]string{}
)

// t02RegisterOutbound adds server to client root types to the reflection walk.
func t02RegisterOutbound(samples ...any) {
	for _, s := range samples {
		t02OutboundRoots = append(t02OutboundRoots, reflect.TypeOf(s))
	}
}

func init() {
	// Every payload of this task that the server builds or relays (a C to C relay is
	// also a server to client message). The C to S only structs are the exemptions above.
	t02RegisterOutbound(
		SessionHello{}, SessionResume{}, SessionWelcome{}, SessionPong{}, SessionShutdown{}, SessionKicked{}, APITokenGrant{},
		RoomJoined{}, RoomDenied{}, RoomPeerJoined{}, RoomPeerLeft{}, RoomPeerUpdated{}, RoomUpdated{}, RoomLeave{}, RoomUnlock{},
		RoomJoinLockSet{}, RoomPasswordCheckResult{}, TimeLimitState{}, TimeLimitEnded{},
		LobbyEntry{}, LobbyWaiting{}, LobbyAdmitted{}, LobbyRejected{}, LobbyList{}, LobbySet{},
		PeerInfo{}, PeerStatus{}, PeerRename{}, PeerChanges{},
		ModerationNoiseSuppression{}, ModerationKick{}, ModerationBan{}, ModerationEjectAll{}, ModerationRecordingNotice{},
		ModerationRoleSet{}, ModerationResult{},
		WebRTCOffer{}, WebRTCAnswer{}, WebRTCIce{}, WebRTCRestart{},
		ChatBody{}, ChatRelay{}, ChatRoomEmoji{},
		CaptionRequestStart{}, CaptionConsent{}, SpeechBody{}, CaptionRelay{}, CaptionState{},
	)
}

func init() {
	// Every payload of the wb, annotate, file, player, geo, poll, breakout and AI
	// namespaces that the server builds or relays. C to S only structs are listed
	// too: the walk finds nothing in them and a field added later is caught.
	t02RegisterOutbound(
		WbSnapshotGetResult{}, WbStoredObject{}, WbMeta{}, WbSnapshot{}, WbObjectUpsert{}, WbObjectUpserted{}, WbObjectRemove{},
		WbObjectRemoved{}, WbPointer{}, WbAction{}, WbVersionResult{},
		AnnotatePermissions{}, AnnotateStroke{}, AnnotateLaser{}, AnnotateShapeCreate{}, AnnotateShapeMove{}, AnnotateRef{},
		AnnotateClear{}, AnnotateText{}, AnnotateTextMove{}, StrokeBody{}, ShapeBody{}, TextBody{},
		StoredShape{}, StoredText{}, AnnotationsState{},
		FileMeta{}, FileMetaMsg{}, FileAbort{}, FileReceiveAbort{},
		PlayerOpen{}, PlayerClose{}, PlayerState{},
		GeoRequest{}, GeoPosition{}, GeoGrant{}, GeoDeny{},
		PollCreateResult{}, PollOptionView{}, PollView{}, PollList{}, PollUpdate{}, PollDeleted{},
		BreakoutMember{}, BreakoutHelp{}, BreakoutRoomView{}, BreakoutRoomRef{}, BreakoutState{}, BreakoutStatePush{},
		BreakoutOpenResult{}, BreakoutMoveOrder{}, BreakoutHelpNotice{}, BreakoutTicket{}, BreakoutMessage{}, BreakoutWarning{},
		AIRequestResult{}, AIChunk{}, AIUsage{}, AIDone{}, AIError{}, AIPolicyProvider{}, AIPolicy{}, TranslateResult{}, TranscribeResult{},
	)
}

// t02JSONKey returns the JSON object key of a struct field, and false when the field is not encoded.
func t02JSONKey(f reflect.StructField) (string, bool) {
	tag := f.Tag.Get("json")
	if tag == "-" {
		return "", false
	}
	if name, _, _ := strings.Cut(tag, ","); name != "" {
		return name, true
	}
	return f.Name, true
}

// t02BannedTypeIn returns the forbidden network address type that rt is or contains
// through pointers, slices, arrays and maps, or "".
func t02BannedTypeIn(rt reflect.Type) string {
	if name := rt.PkgPath() + "." + rt.Name(); rt.Name() != "" && t02ForbiddenTypes[name] {
		return name
	}
	switch rt.Kind() {
	case reflect.Pointer, reflect.Slice, reflect.Array:
		return t02BannedTypeIn(rt.Elem())
	case reflect.Map:
		if k := t02BannedTypeIn(rt.Key()); k != "" {
			return k
		}
		return t02BannedTypeIn(rt.Elem())
	}
	return ""
}

// t02WalkOutbound reports every forbidden field reachable from rt: by JSON key, by
// Go name, or by type. Fields listed in exempt ("Type.GoField") are skipped.
func t02WalkOutbound(rt reflect.Type, path string, seen map[reflect.Type]bool, exempt map[string]string, report func(path, why string)) {
	switch rt.Kind() {
	case reflect.Pointer, reflect.Slice, reflect.Array:
		t02WalkOutbound(rt.Elem(), path+"[]", seen, exempt, report)
	case reflect.Map:
		t02WalkOutbound(rt.Key(), path+"{key}", seen, exempt, report)
		t02WalkOutbound(rt.Elem(), path+"{}", seen, exempt, report)
	case reflect.Struct:
		if seen[rt] {
			return
		}
		seen[rt] = true
		for i := 0; i < rt.NumField(); i++ {
			f := rt.Field(i)
			if !f.IsExported() {
				continue
			}
			key, ok := t02JSONKey(f)
			if !ok {
				continue
			}
			p := path + "." + key
			_, skip := exempt[rt.Name()+"."+f.Name]
			if !skip {
				if why := t02ForbiddenKey(key); why != "" {
					report(p, why)
				} else if why := t02ForbiddenKey(f.Name); why != "" {
					report(p+" (Go field "+f.Name+")", why)
				}
				if bt := t02BannedTypeIn(f.Type); bt != "" {
					report(p+" (type "+bt+")", "network address type")
				}
			}
			t02WalkOutbound(f.Type, p, seen, exempt, report)
		}
	}
}

// t02Field is one field of a struct found by the source scan.
type t02Field struct {
	Name    string // Go name; for an embedded field, the type name
	Key     string // JSON key from the tag, "" when untagged
	BadType string // forbidden network address type used by the field, "" when none
}

// t02Struct is a struct type declared at package level.
type t02Struct struct {
	Name, File string
	Fields     []t02Field
}

// t02ParseStructs parses one Go source and returns its package-level struct types,
// including the fields of anonymous structs nested in them. Embedded fields count:
// their tag is read like any other.
func t02ParseStructs(fset *token.FileSet, file string, src any) ([]t02Struct, error) {
	f, err := parser.ParseFile(fset, file, src, 0)
	if err != nil {
		return nil, err
	}
	var out []t02Struct
	for _, d := range f.Decls {
		gd, ok := d.(*ast.GenDecl)
		if !ok || gd.Tok != token.TYPE {
			continue
		}
		for _, sp := range gd.Specs {
			ts := sp.(*ast.TypeSpec)
			st := t02Struct{Name: ts.Name.Name, File: file}
			ast.Inspect(ts.Type, func(n ast.Node) bool {
				s, ok := n.(*ast.StructType)
				if !ok {
					return true
				}
				for _, fl := range s.Fields.List {
					var key string
					if fl.Tag != nil {
						if raw, err := strconv.Unquote(fl.Tag.Value); err == nil {
							key, _, _ = strings.Cut(reflect.StructTag(raw).Get("json"), ",")
						}
					}
					if key == "-" {
						continue
					}
					bad := ""
					ast.Inspect(fl.Type, func(tn ast.Node) bool {
						if se, ok := tn.(*ast.SelectorExpr); ok {
							if x, ok := se.X.(*ast.Ident); ok {
								switch x.Name {
								case "netip":
									if t02ForbiddenTypes["net/netip."+se.Sel.Name] {
										bad = "net/netip." + se.Sel.Name
									}
								case "net":
									if t02ForbiddenTypes["net."+se.Sel.Name] {
										bad = "net." + se.Sel.Name
									}
								}
							}
						}
						return true
					})
					names := []string{}
					for _, nm := range fl.Names {
						names = append(names, nm.Name)
					}
					if len(names) == 0 { // embedded: the field is named after its type
						e := fl.Type
						for {
							switch x := e.(type) {
							case *ast.StarExpr:
								e = x.X
								continue
							case *ast.SelectorExpr:
								names = append(names, x.Sel.Name)
							case *ast.Ident:
								names = append(names, x.Name)
							}
							break
						}
					}
					for _, nm := range names {
						st.Fields = append(st.Fields, t02Field{Name: nm, Key: key, BadType: bad})
					}
				}
				return true
			})
			if len(st.Fields) > 0 {
				out = append(out, st)
			}
		}
	}
	return out, nil
}

// t02EvalStruct returns the forbidden fields of st. A field named in exempt
// ("Type.GoField") is not reported and is marked in used.
func t02EvalStruct(st t02Struct, exempt map[string]string, used map[string]bool) (all, reported []string) {
	for _, f := range st.Fields {
		var why []string
		if w := t02ForbiddenKey(f.Name); w != "" {
			why = append(why, f.Name+" ("+w+")")
		}
		if f.Key != "" && f.Key != f.Name {
			if w := t02ForbiddenKey(f.Key); w != "" {
				why = append(why, f.Key+" ("+w+")")
			}
		}
		if f.BadType != "" {
			why = append(why, f.Name+" of type "+f.BadType)
		}
		if len(why) == 0 {
			continue
		}
		all = append(all, why...)
		if _, ok := exempt[st.Name+"."+f.Name]; ok {
			used[st.Name+"."+f.Name] = true
			continue
		}
		reported = append(reported, why...)
	}
	sort.Strings(all)
	sort.Strings(reported)
	return all, reported
}

// t02ScanStructs parses the non-test files of the package and returns every struct type.
func t02ScanStructs(t *testing.T) []t02Struct {
	t.Helper()
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	fset := token.NewFileSet()
	var out []t02Struct
	files := 0
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		files++
		sts, err := t02ParseStructs(fset, name, nil)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		out = append(out, sts...)
	}
	if files < 8 {
		t.Fatalf("source scan saw only %d non-test files: the working directory is not the package directory", files)
	}
	return out
}

// TestOutboundTicketsAreAllowed pins that the "ticket" members of the breakout
// messages are not forbidden names and need no exemption: BreakoutMoveOrder.Ticket
// and BreakoutTicket.Ticket are signed room-join tickets (02 section 5.16) that the
// hub addresses to the one peer they are issued for. They are credentials for that
// peer and for nobody else, expire (ExpiresAt), are revocable by jti, and carry no
// server secret: the signing key never appears in a message. A rename of the field
// to something the scan flags, or an exemption entry for it, fails here.
func TestOutboundTicketsAreAllowed(t *testing.T) {
	for _, rt := range []reflect.Type{reflect.TypeOf(BreakoutMoveOrder{}), reflect.TypeOf(BreakoutTicket{})} {
		f, ok := rt.FieldByName("Ticket")
		if !ok {
			t.Fatalf("%s has no Ticket field", rt.Name())
		}
		if key, _ := t02JSONKey(f); key != "ticket" {
			t.Errorf("%s.Ticket is encoded as %q, want ticket", rt.Name(), key)
		}
		if why := t02ForbiddenKey(f.Name); why != "" {
			t.Errorf("%s.Ticket is a forbidden name (%s)", rt.Name(), why)
		}
		if _, ok := rt.FieldByName("ExpiresAt"); !ok {
			t.Errorf("%s carries a ticket without its expiry", rt.Name())
		}
		t02WalkOutbound(rt, rt.Name(), map[reflect.Type]bool{}, nil, func(path, why string) {
			t.Errorf("%s: forbidden field (%s) without any exemption", path, why)
		})
		for _, key := range []string{rt.Name() + ".Ticket", "Ticket"} {
			if _, exempt := t02FieldExemptions[key]; exempt {
				t.Errorf("exemption %q for a ticket: tickets are not forbidden names", key)
			}
		}
	}
	for _, name := range []string{"ticket", "breakoutTicket", "Ticket"} {
		if why := t02ForbiddenKey(name); why != "" {
			t.Errorf("t02ForbiddenKey(%q) = %q, want allowed", name, why)
		}
	}
}

func TestNoSecretsInOutbound(t *testing.T) {
	t.Run("detector", func(t *testing.T) {
		// The walker and the key rules must catch each form of leak, nested anywhere.
		type leakIP struct {
			IP string `json:"ip"`
		}
		type leakNested struct {
			Peers []map[string]*struct {
				Inner struct {
					ClientUUID string `json:"clientUuid"`
				} `json:"inner"`
			} `json:"peers"`
		}
		type leakRenamed struct {
			Password string `json:"p"`
		}
		type leakHash struct {
			PwHash string `json:"pwHash"`
		}
		type ReviewAddr string
		type leakEmbeddedTag struct {
			ReviewAddr `json:"ip"`
		}
		type leakNames struct {
			A string `json:"ipv4"`
			B string `json:"remoteAddress"`
			C string `json:"apiKey"`
			D string `json:"privateKey"`
			E string `json:"clavis"`
			F string `json:"addr"`
		}
		type leakAddr struct {
			Where netip.Addr `json:"where"`
		}
		type leakNetIP struct {
			Many []net.IP `json:"many"`
		}
		type leakAddrMap struct {
			ByPeer map[string]*netip.AddrPort `json:"byPeer"`
		}
		type clean struct {
			PeerID     string `json:"peerId"`
			Credential string `json:"credential"` // ephemeral TURN credential: allowed
			Ticket     string `json:"ticket"`     // JWT addressed to its one recipient: allowed
			Token      string `json:"token"`
			Skipped    string `json:"-"`
		}
		for _, tc := range []struct {
			name   string
			v      any
			exempt map[string]string
			want   int
		}{
			{"ip", leakIP{}, nil, 1},
			{"nested clientUuid", leakNested{}, nil, 1},
			{"renamed password is caught by its Go name", leakRenamed{}, nil, 1},
			{"hash suffix", leakHash{}, nil, 1},
			{"embedded field with a tag", leakEmbeddedTag{}, nil, 1},
			{"ipv4, remoteAddress, apiKey, privateKey, clavis, addr", leakNames{}, nil, 6},
			{"netip.Addr with an innocuous tag", leakAddr{}, nil, 1},
			{"slice of net.IP", leakNetIP{}, nil, 1},
			{"map of *netip.AddrPort", leakAddrMap{}, nil, 1},
			{"field exemption by Type.Field", leakAddr{}, map[string]string{"leakAddr.Where": "test"}, 0},
			{"exemption of another field does not help", leakAddr{}, map[string]string{"leakAddr.Other": "test"}, 1},
			{"ticket and token are not forbidden", clean{}, nil, 0},
			{"opaque raw message", struct {
				B []byte `json:"b"`
			}{}, nil, 0},
		} {
			got := 0
			t02WalkOutbound(reflect.TypeOf(tc.v), tc.name, map[reflect.Type]bool{}, tc.exempt, func(string, string) { got++ })
			if got != tc.want {
				t.Errorf("walk %s: %d findings, want %d", tc.name, got, tc.want)
			}
		}
		for _, bad := range []string{"clientUuid", "client_uuid", "ClientUUID", "ip", "IP", "ipv4", "IPv6", "ipAddress", "remoteAddr", "remoteAddress", "addr", "Addr",
			"password", "newPassword", "passwordHash", "hash", "pwHash", "bcrypt", "turnSecret", "secret", "apiKey", "api_key", "privateKey", "private-key", "clavis", "clavisKey"} {
			if t02ForbiddenKey(bad) == "" {
				t.Errorf("t02ForbiddenKey(%q) = allowed", bad)
			}
		}
		for _, ok := range []string{"peerId", "displayName", "credential", "username", "resumeToken", "apiToken", "ticket", "token", "breakoutTicket", "locked", "authenticated",
			"shortcodes", "ipv", "tip", "chip", "relay", "fpAuth", "address", "publicKey"} {
			if why := t02ForbiddenKey(ok); why != "" {
				t.Errorf("t02ForbiddenKey(%q) = %q, want allowed", ok, why)
			}
		}
	})

	t.Run("source scan detector", func(t *testing.T) {
		src := `package x
import ("net"; "net/netip")
type Plain struct { PeerID string ` + "`json:\"peerId\"`" + ` }
type EmbeddedTag struct { ReviewAddr ` + "`json:\"ip\"`" + ` }
type EmbeddedPtr struct { *net.IPNet }
type Names struct {
	A string ` + "`json:\"ipv4\"`" + `
	B string ` + "`json:\"remoteAddress\"`" + `
	C string ` + "`json:\"apiKey\"`" + `
}
type Typed struct { Where netip.Addr ` + "`json:\"where\"`" + `; Many []net.IP ` + "`json:\"many\"`" + `; Fine string ` + "`json:\"fine\"`" + ` }
type Nested struct { Inner struct { H string ` + "`json:\"hash\"`" + ` } ` + "`json:\"inner\"`" + ` }
type Skipped struct { Ignored netip.Addr ` + "`json:\"-\"`" + ` }
type Tickets struct { Ticket string ` + "`json:\"ticket\"`" + `; Token string ` + "`json:\"token\"`" + ` }
`
		sts, err := t02ParseStructs(token.NewFileSet(), "x.go", src)
		if err != nil {
			t.Fatal(err)
		}
		byName := map[string]t02Struct{}
		for _, s := range sts {
			byName[s.Name] = s
		}
		for name, want := range map[string]int{"Plain": 0, "EmbeddedTag": 1, "EmbeddedPtr": 1, "Names": 3, "Typed": 2, "Nested": 1, "Skipped": 0, "Tickets": 0} {
			st, ok := byName[name]
			if !ok {
				if name == "Skipped" {
					continue // its only field is json:"-": the struct has no encoded field
				}
				t.Fatalf("struct %s not parsed", name)
			}
			_, reported := t02EvalStruct(st, nil, map[string]bool{})
			if len(reported) != want {
				t.Errorf("%s: %d findings %v, want %d", name, len(reported), reported, want)
			}
		}
		// A field exemption silences exactly its field and is marked used; an unused one stays unused.
		used := map[string]bool{}
		exempt := map[string]string{"Typed.Where": "test", "Typed.Missing": "stale", "Names.A": "test"}
		_, reported := t02EvalStruct(byName["Typed"], exempt, used)
		if len(reported) != 1 || !used["Typed.Where"] || used["Typed.Missing"] {
			t.Errorf("exemption handling: reported=%v used=%v", reported, used)
		}
	})

	t.Run("reflection over the registered S to C types", func(t *testing.T) {
		if len(t02OutboundRoots) < 100 {
			t.Fatalf("only %d outbound roots registered", len(t02OutboundRoots))
		}
		seen := map[reflect.Type]bool{}
		for _, rt := range t02OutboundRoots {
			t02WalkOutbound(rt, rt.Name(), seen, t02FieldExemptions, func(path, why string) {
				t.Errorf("%s: forbidden field (%s) in a server to client struct", path, why)
			})
		}
		// The walk must really reach the nested types, not stop at the roots.
		for _, nested := range []reflect.Type{reflect.TypeOf(PeerInfo{}), reflect.TypeOf(ICEServer{}), reflect.TypeOf(PeerMediaPatch{}), reflect.TypeOf(LobbyEntry{})} {
			if !seen[nested] {
				t.Errorf("walk did not reach %s", nested)
			}
		}
	})

	t.Run("source scan of every struct of the package", func(t *testing.T) {
		structs := t02ScanStructs(t)
		if len(structs) < 60 {
			t.Errorf("scanned only %d structs", len(structs))
		}
		exempted, used := map[string]bool{}, map[string]bool{}
		for _, st := range structs {
			all, reported := t02EvalStruct(st, t02FieldExemptions, used)
			if _, exempt := t02ClientOnlyTypes[st.Name]; exempt {
				exempted[st.Name] = true
				if len(all) == 0 {
					t.Errorf("%s (%s) is exempted as client-only but has no forbidden field: remove the stale exemption", st.Name, st.File)
				}
				continue
			}
			for _, h := range reported {
				t.Errorf("%s (%s): %s; a struct the server may send cannot carry it (client-only structs go in t02ClientOnlyTypes, single fields in t02FieldExemptions)", st.Name, st.File, h)
			}
		}
		for name := range t02ClientOnlyTypes {
			if !exempted[name] {
				t.Errorf("exemption %q matches no struct in the package", name)
			}
		}
		for key := range t02FieldExemptions {
			if !used[key] {
				t.Errorf("field exemption %q matches no forbidden field: remove the stale exemption", key)
			}
		}
	})
}
