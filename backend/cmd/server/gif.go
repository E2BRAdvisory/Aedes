package main

import (
	"log/slog"
	"net/http"

	"github.com/E2BRAdvisory/aedes/backend/internal/api"
	"github.com/E2BRAdvisory/aedes/backend/internal/auth"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/gif"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// The GIF search proxy (P3-T13): /api/v1/gif/search and /api/v1/gif/trending behind the room
// session (scope gif), the feature switch and the rate class `gif`. The CDN allow-list is the one
// of protocol.GIFMediaHosts, shared with the hub (chat.relay of kind gif) and the CSP img-src.

// gifImgHosts are the CSP img-src sources of the GIF CDN: the allow-list hosts, only while the
// feature is on (a server without GIF search lets no browser fetch from the CDN).
func gifImgHosts(c config.GIFConfig) []string {
	if !c.Enabled {
		return nil
	}
	hosts := protocol.GIFMediaHosts()
	out := make([]string, 0, len(hosts))
	for _, h := range hosts {
		out = append(out, "https://"+h)
	}
	return out
}

// registerGIF builds the provider (a Disabled one when gif.enabled is false) and mounts the
// routes. transport replaces the upstream transport (tests only; nil in production).
func (a *app) registerGIF(rt *api.Router, cfg *config.Config, rate api.Middleware, logger *slog.Logger, transport http.RoundTripper) error {
	var provider gif.Provider = gif.Disabled{}
	if cfg.GIF.Enabled {
		c, err := gif.New(gif.Options{
			Key: cfg.GIF.KlipyKey, ContentFilter: cfg.GIF.ContentFilter,
			MediaAllowed: protocol.IsGIFMediaURL, Transport: transport, Logger: logger,
		})
		if err != nil {
			return err
		}
		a.closers = append(a.closers, c.Close)
		provider = c
	}
	return api.RegisterGIF(rt, api.GIFOptions{
		Provider:     provider,
		RoomSession:  a.roomSession.Middleware(auth.ScopeGIF),
		RateLimit:    rate,
		DefaultLimit: cfg.GIF.Limit,
		Logger:       logger,
	})
}
