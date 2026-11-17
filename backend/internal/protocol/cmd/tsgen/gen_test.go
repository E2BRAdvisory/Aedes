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
		"export type CollabMsg =", "export const ReservedRoomIDs", "export const EmojiRanges", "export const WbObjectTypes",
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
	// the committed file is the output (the CI job "contract" checks the same through git)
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
	if b, _ := resolveConst(block{kind: "const", name: "D", text: "export const D = 16 << 10;"}, &pkgInfo{}); b.text != "export const D = 16 << 10;" {
		t.Errorf("literal expression rewritten: %q", b.text)
	}
}
