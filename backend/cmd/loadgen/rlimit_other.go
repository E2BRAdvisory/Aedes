//go:build loadgen && !unix

package main

func raiseFileLimit() uint64 { return 0 }
