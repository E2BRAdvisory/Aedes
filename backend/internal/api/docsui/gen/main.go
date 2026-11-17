// Command gen compresses the pinned Redoc bundle into redoc.standalone.js.gz
// (no timestamp, no file name in the gzip header, best compression):
//
//	npm pack redoc@3.1.0 && tar xzf redoc-3.1.0.tgz
//	go run ./gen -in package/bundles/redoc.standalone.js -out redoc.standalone.js.gz
//
// It is not a go:generate directive because its input is not in the repository;
// docsui's tests pin the SHA-256 of the DECOMPRESSED bundle.
package main

import (
	"bytes"
	"compress/gzip"
	"flag"
	"fmt"
	"os"
)

func main() {
	in := flag.String("in", "", "redoc.standalone.js from the npm package")
	out := flag.String("out", "redoc.standalone.js.gz", "destination")
	flag.Parse()
	src, err := os.ReadFile(*in) // #nosec G304 -- developer tool
	if err != nil {
		fmt.Fprintln(os.Stderr, "gen:", err)
		os.Exit(1)
	}
	var buf bytes.Buffer
	zw, err := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if err == nil {
		_, err = zw.Write(src)
	}
	if err == nil {
		err = zw.Close()
	}
	if err == nil {
		err = os.WriteFile(*out, buf.Bytes(), 0o600)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "gen:", err)
		os.Exit(1)
	}
}
