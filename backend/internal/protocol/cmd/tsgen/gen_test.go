package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testOptions() options { return options{configPath: "../../tygo.yaml", pkgDir: "../.."} }

func TestTsgenDeterministicAndComplete(t *testing.T) {
	a, err := generate(testOptions())
	if err != nil {
		t.Fatal(err)
	}
	b, err := generate(testOptions())
	if err != nil || a != b {
		t.Fatalf("two runs differ (err %v)", err)
	}
	for _, want := range []string{
		"DO NOT EDIT", "export type Sealable<T> = T | Sealed;", "export type FabricObject =",
		"export interface AnnotatePermissions extends AnnotateTarget", "export interface SessionError extends ErrorBody",
		"export type TimeLimitStarted = TimeLimitState;", "export type RecordingNotice = ModerationRecordingNotice;",
		"export type ErrorCode =\n  | \"protocol.bad_json\"", "export type Role =\n  | \"host\"",
		"export type CollabMsg =", "export const ReservedRoomIDs", `export const GIFMediaHosts: readonly string[] = ["static.klipy.com", "static1.klipy.com", "static2.klipy.com"];`, "export const EmojiRanges", "export const WbObjectTypes",
		"export const WbNestedTypes", "export type C2SMessageType =", "export type S2CMessageType =", "export interface C2SPayloadMap",
		"export interface S2CPayloadMap", "export type PayloadOf<", "export const C2S_SPECS", "export const S2C_SPECS", "export interface S2CLimits", "export const ERROR_CODES",
		"version: number /* uint64 */", "export interface Envelope<T extends MessageType = MessageType, P = unknown>", "export type Msg<T extends MessageType", "& { type: T; payload: P };",
		"export type ClientToServer = { [K in C2SMessageType]: Msg<K, C2SPayloadMap[K]> }[C2SMessageType];",
		"export type ServerToClient = { [K in S2CMessageType]: Msg<K, S2CPayloadMap[K]> }[S2CMessageType];",
		"export type ClientType = C2SMessageType;", "export type ServerType = S2CMessageType;", "payload?: P;", "\"wb.object.upsert\": { class: \"request\"", "\"wb.snapshot\": { maxBytes: 1048576, maxDepth: 32, maxTokens: 524288 }", "\"wb.object.upsert\": { maxBytes: 656384, maxDepth: 18, maxTokens: 100100 }",
	} {
		if !strings.Contains(a, want) {
			t.Errorf("output lacks %q", want)
		}
	}
	for _, bad := range []string{"interface CodedError", "interface Validator", "interface DecodeLimits", "TransportWS", ": any", "= any;", "Sealable = "} {
		if strings.Contains(a, bad) {
			t.Errorf("output contains %q", bad)
		}
	}
	// the committed file is the output (the release checklist checks the same with `go generate` and `git diff --exit-code`)
	if committed, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "frontend", "src", "core", "signaling", "protocol.gen.ts")); err == nil && string(committed) != a {
		t.Error("frontend/src/core/signaling/protocol.gen.ts is stale: run go generate")
	}
}

func TestTsgenParseBlocks(t *testing.T) {
	in := "// Code generated\n\n//////////\n// source: x.go\n\n/**\n * Doc.\n */\nexport interface A {\n  x: number;\n}\nexport const B = 1 << 2;\n"
	bl, err := parseBlocks(in)
	if err != nil || len(bl) != 2 || bl[0].name != "A" || bl[0].kind != "interface" || !strings.Contains(bl[0].text, "x: number") || bl[1].name != "B" {
		t.Fatalf("%v %+v", err, bl)
	}
	if _, err := parseBlocks("garbage line\n"); err == nil {
		t.Error("garbage accepted")
	}
	b, err := resolveConst(block{kind: "const", name: "C", text: "export const C = A - B;"}, &pkgInfo{numbers: map[string]string{"C": "3"}})
	if err != nil || b.text != "export const C = 3 /* A - B */;" {
		t.Errorf("%v %q", err, b.text)
	}
	if b, _ := resolveConst(block{kind: "const", name: "D", text: "export const D = 10_000;"}, &pkgInfo{}); b.text != "export const D = 10_000;" {
		t.Errorf("plain literal rewritten: %q", b.text)
	}
}

func TestTsgenEvaluatedConstants(t *testing.T) {
	dir := t.TempDir()
	src := `package protocol

type Size int64

const (
	Two30     int64 = 2 << 30
	Shift31         = 1 << 31
	Shift40         = 1 << 40
	Product         = 10 * 60
	Derived         = Product + Two30/2
	Plain           = 42
	Typed     Size = 3 << 20
	Half            = 3.0 / 2
)

const (
	IotaA = iota + 1
	IotaB
	IotaC
)
`
	if err := os.WriteFile(filepath.Join(dir, "c.go"), []byte(src), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := analyse(dir)
	if err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{
		"Two30": "2147483648", "Shift31": "2147483648", "Shift40": "1099511627776", "Product": "600",
		"Derived": "1073742424", "Plain": "42", "Typed": "3145728", "Half": "1.5",
		"IotaA": "1", "IotaB": "2", "IotaC": "3",
	} {
		if got := info.numbers[name]; got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	b, err := resolveConst(block{kind: "const", name: "Two30", text: "export const Two30: number /* int64 */ = 2 << 30;"}, info)
	if err != nil || b.text != "export const Two30: number /* int64 */ = 2147483648 /* 2 << 30 */;" {
		t.Errorf("%v %q", err, b.text)
	}
	b, err = resolveConst(block{kind: "const", name: "Derived", text: "export const Derived = Product + Two30 / 2;"}, info)
	if err != nil || !strings.Contains(b.text, "= 1073742424 /*") {
		t.Errorf("%v %q", err, b.text)
	}
}

func TestTsgenRejectsUnsafeInteger(t *testing.T) {
	dir := t.TempDir()
	for name, src := range map[string]string{
		"max":      "package protocol\nconst Big = 1<<53 - 1\n",
		"over":     "package protocol\nconst Big = 1 << 53\n",
		"negative": "package protocol\nconst Big = -(1 << 60)\n",
	} {
		sub := filepath.Join(dir, name)
		if err := os.MkdirAll(sub, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(sub, "c.go"), []byte(src), 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := analyse(sub)
		if (name == "max") != (err == nil) {
			t.Errorf("%s: err %v", name, err)
		}
		if err != nil && !strings.Contains(err.Error(), "MAX_SAFE_INTEGER") {
			t.Errorf("%s: unclear error %v", name, err)
		}
	}
}
