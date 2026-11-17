package buildinfo

import "testing"

func TestString(t *testing.T) {
	origVersion, origCommit := Version, Commit
	t.Cleanup(func() { Version, Commit = origVersion, origCommit })

	tests := []struct {
		name    string
		version string
		commit  string
		want    string
	}{
		{"defaults", "dev", "unknown", "aedes dev (unknown)"},
		{"stamped", "1.2.3", "abc1234", "aedes 1.2.3 (abc1234)"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			Version, Commit = tt.version, tt.commit
			if got := String(); got != tt.want {
				t.Fatalf("String() = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestDefaults(t *testing.T) {
	if Version == "" || Commit == "" {
		t.Fatalf("Version and Commit must never be empty (Version=%q Commit=%q)", Version, Commit)
	}
}
