//go:build loadgen && unix

package main

import "syscall"

// raiseFileLimit lifts the soft limit of open files to the hard limit and returns the limit now in force
// (0 when it cannot be read): every simulated session holds a socket.
func raiseFileLimit() uint64 {
	var rl syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_NOFILE, &rl); err != nil {
		return 0
	}
	if rl.Cur < rl.Max {
		want := rl.Max
		if want > 1<<20 {
			want = 1 << 20
		}
		old := rl.Cur
		rl.Cur = want
		if err := syscall.Setrlimit(syscall.RLIMIT_NOFILE, &rl); err != nil {
			rl.Cur = old
		}
	}
	return uint64(rl.Cur) // #nosec G115 -- the limit is a non-negative count; the field is uint64 on every unix but is converted for the 32-bit ones
}
