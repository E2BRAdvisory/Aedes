// Package buildinfo exposes the version metadata stamped into the binary.
//
// Version and Commit are overridden at link time:
//
//	go build -ldflags "-X github.com/e22bradvisory/aedes/backend/internal/buildinfo.Version=1.2.3 \
//	                   -X github.com/e22bradvisory/aedes/backend/internal/buildinfo.Commit=abc1234"
//
// The package is stdlib-only and may be imported from anywhere.
package buildinfo

// Version and Commit are variables (not constants) so that -ldflags -X can set them.
var (
	// Version is the semantic version of the build, or "dev" for local builds.
	Version = "dev"
	// Commit is the VCS revision of the build, or "unknown" for local builds.
	Commit = "unknown"
)

// String returns a single-line human readable description, e.g. "aedes 1.2.3 (abc1234)".
func String() string {
	return "aedes " + Version + " (" + Commit + ")"
}
