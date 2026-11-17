package docsui

import (
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBundleMatchesNpmPackage(t *testing.T) {
	zr, err := gzip.NewReader(strings.NewReader(string(mustRead("redoc.standalone.js.gz"))))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(raw)
	if got := hex.EncodeToString(sum[:]); got != BundleSHA256 {
		t.Fatalf("decompressed bundle sha256 %s, want %s (redoc@%s)", got, BundleSHA256, Version)
	}
}

func TestAcceptsGzip(t *testing.T) {
	for h, want := range map[string]bool{
		"": false, "gzip": true, "br, gzip;q=0.5": true, "GZIP": true, "gzip;q=0": false, "gzip; q=0.0": false,
		"identity": false, "deflate, br": false, "x-gzip": false,
	} {
		if acceptsGzip(h) != want {
			t.Errorf("acceptsGzip(%q) = %v", h, !want)
		}
	}
}

func TestServeBundleRepresentations(t *testing.T) {
	get := func(method, ae string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/api/v1/docs/redoc.standalone.js", nil)
		if ae != "" {
			r.Header.Set("Accept-Encoding", ae)
		}
		w := httptest.NewRecorder()
		if !Serve(w, r, "redoc.standalone.js") {
			t.Fatal("not served")
		}
		return w
	}
	gz, id := get("GET", "gzip"), get("GET", "")
	if gz.Header().Get("Content-Encoding") != "gzip" || id.Header().Get("Content-Encoding") != "" {
		t.Fatalf("encodings %q %q", gz.Header().Get("Content-Encoding"), id.Header().Get("Content-Encoding"))
	}
	for _, w := range []*httptest.ResponseRecorder{gz, id} {
		if !strings.Contains(w.Header().Get("Vary"), "Accept-Encoding") {
			t.Error("missing Vary")
		}
	}
	if gz.Header().Get("ETag") == id.Header().Get("ETag") || gz.Header().Get("ETag") == "" {
		t.Errorf("etags %q %q", gz.Header().Get("ETag"), id.Header().Get("ETag"))
	}
	zr, err := gzip.NewReader(gz.Body)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(zr)
	sum := sha256.Sum256(id.Body.Bytes())
	if hex.EncodeToString(sum[:]) != BundleSHA256 || string(raw) != id.Body.String() {
		t.Fatal("identity body is not the inflated bundle")
	}
	if h := get("HEAD", "gzip"); h.Body.Len() != 0 || h.Header().Get("Content-Length") == "" {
		t.Error("HEAD")
	}
}
