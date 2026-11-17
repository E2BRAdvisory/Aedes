package protocol

// The TypeScript contract of the frontend is generated from this package. cmd/tsgen runs tygo (as a
// library, at the version pinned in go.mod, so that the Go toolchain is the module's) on the structs,
// aliases and constants, and adds the unions of literals, the message registry and the tables. The
// output is committed; CI runs `go generate ./...` and fails on any difference (job "contract").
//
//go:generate go run ./cmd/tsgen -config tygo.yaml -out ../../../frontend/src/core/signaling/protocol.gen.ts
