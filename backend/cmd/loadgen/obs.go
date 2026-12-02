//go:build loadgen

package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// obsClient reads the server's pprof endpoint (a binary built with -tags loadgen and AEDES_PPROF_ADDR) and its
// Prometheus endpoint. Both are optional: a run without them still measures the latencies.
type obsClient struct {
	pprofURL   string
	metricsURL string
	token      string
	http       *http.Client
}

func newObsClient(pprofURL, metricsURL string) *obsClient {
	return &obsClient{
		pprofURL: strings.TrimRight(pprofURL, "/"), metricsURL: metricsURL,
		token: os.Getenv("LOADGEN_METRICS_TOKEN"),
		// No keep-alive: an idle connection is a goroutine of the server and would skew the goroutine baseline.
		http: &http.Client{Transport: &http.Transport{DisableKeepAlives: true}},
	}
}

func (o *obsClient) get(ctx context.Context, url string, auth bool) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, fmt.Errorf("request: %w", err)
	}
	if auth && o.token != "" {
		req.Header.Set("Authorization", "Bearer "+o.token)
	}
	resp, err := o.http.Do(req) // #nosec G107 G704 -- an operator-supplied loopback or lab address
	if err != nil {
		return nil, fmt.Errorf("get: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		return nil, fmt.Errorf("get: HTTP %d", resp.StatusCode)
	}
	return resp.Body, nil
}

// goroutines returns the goroutine count of the server from the first line of the text profile.
func (o *obsClient) goroutines(ctx context.Context) (int, error) {
	if o.pprofURL == "" {
		return 0, fmt.Errorf("no pprof URL")
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	body, err := o.get(ctx, o.pprofURL+"/debug/pprof/goroutine?debug=1", false)
	if err != nil {
		return 0, err
	}
	defer func() { _ = body.Close() }()
	line, err := bufio.NewReader(io.LimitReader(body, 4096)).ReadString('\n')
	if err != nil && line == "" {
		return 0, fmt.Errorf("read profile: %w", err)
	}
	// "goroutine profile: total 123"
	i := strings.LastIndex(line, "total ")
	if i < 0 {
		return 0, fmt.Errorf("unexpected profile header")
	}
	n, err := strconv.Atoi(strings.TrimSpace(line[i+len("total "):]))
	if err != nil {
		return 0, fmt.Errorf("profile header: %w", err)
	}
	return n, nil
}

// save fetches a profile into dir/name and returns the path.
func (o *obsClient) save(ctx context.Context, path, dir, name string, timeout time.Duration) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	body, err := o.get(ctx, o.pprofURL+path, false)
	if err != nil {
		return "", err
	}
	defer func() { _ = body.Close() }()
	dst := filepath.Join(dir, name)
	f, err := os.Create(dst) // #nosec G304 -- dir is the operator's output directory
	if err != nil {
		return "", fmt.Errorf("create: %w", err)
	}
	if _, err := io.Copy(f, body); err != nil {
		_ = f.Close()
		return "", fmt.Errorf("write: %w", err)
	}
	if err := f.Close(); err != nil {
		return "", fmt.Errorf("close: %w", err)
	}
	return dst, nil
}

// Process is a sample of the server process from /metrics.
type Process struct {
	RSSBytes   int64 `json:"rss_bytes"`
	Goroutines int   `json:"goroutines"`
}

// process scrapes process_resident_memory_bytes and go_goroutines.
func (o *obsClient) process(ctx context.Context) (Process, error) {
	if o.metricsURL == "" {
		return Process{}, fmt.Errorf("no metrics URL")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	body, err := o.get(ctx, o.metricsURL, true)
	if err != nil {
		return Process{}, err
	}
	defer func() { _ = body.Close() }()
	var p Process
	sc := bufio.NewScanner(io.LimitReader(body, 8<<20))
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		line := sc.Text()
		switch {
		case strings.HasPrefix(line, "process_resident_memory_bytes "):
			if f, err := strconv.ParseFloat(strings.TrimSpace(line[len("process_resident_memory_bytes "):]), 64); err == nil {
				p.RSSBytes = int64(f)
			}
		case strings.HasPrefix(line, "go_goroutines "):
			if f, err := strconv.ParseFloat(strings.TrimSpace(line[len("go_goroutines "):]), 64); err == nil {
				p.Goroutines = int(f)
			}
		}
	}
	if err := sc.Err(); err != nil {
		return Process{}, fmt.Errorf("scan metrics: %w", err)
	}
	if p.RSSBytes == 0 {
		return Process{}, fmt.Errorf("process_resident_memory_bytes not found")
	}
	return p, nil
}
