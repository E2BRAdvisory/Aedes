package api

import (
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/logging"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
	"github.com/E2BRAdvisory/aedes/backend/internal/webhook"
)

// IntegrationOptions are shared by the Slack and Mattermost handlers.
type IntegrationOptions struct {
	// Config returns the current integrations section (live: it is read on
	// every request so a reload takes effect). Required.
	Config func() config.IntegrationsConfig
	// PublicURL returns server.public_url, the only source of the invite URL
	// (the Host header is never used). Required.
	PublicURL func() string
	// RateLimit is the hook for the rate class of the route (cmd/server injects
	// it); nil means none.
	RateLimit Middleware
	// Now is the clock (anti-replay window); nil means time.Now.
	Now func() time.Time
	// Logger receives denials (never bodies, tokens or signatures); nil means slog.Default.
	Logger *slog.Logger
}

func (o IntegrationOptions) now() time.Time {
	if o.Now != nil {
		return o.Now()
	}
	return time.Now()
}

func (o IntegrationOptions) route(rt *Router) chi.Router {
	if o.RateLimit != nil {
		return rt.Pages.With(o.RateLimit)
	}
	return rt.Pages
}

// publicLink builds <public_url>/<elems...>, or "" when public_url is not a
// usable http(s) URL. The request Host is never involved.
func publicLink(publicURL string, elems ...string) string {
	u, err := url.Parse(strings.TrimSpace(publicURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ""
	}
	u.RawQuery, u.Fragment, u.User = "", "", nil
	return u.JoinPath(elems...).String()
}

// readRawBody reads the whole body once, under the limit.
func readRawBody(w http.ResponseWriter, r *http.Request, max int64) ([]byte, error) {
	if err := LimitBody(w, r, max); err != nil {
		return nil, err
	}
	return io.ReadAll(r.Body)
}

// RegisterSlack mounts POST /slack. Authentication is the Slack signature
// itself, not an API key. The per-IP rate limit (IntegrationOptions.RateLimit)
// is mandatory in the wiring: the route is reachable by anyone. Disabled (or enabled without a signing secret) the
// route answers 503 feature.disabled, as [04] describes.
func RegisterSlack(rt *Router, o IntegrationOptions) {
	o.route(rt).Post("/slack", func(w http.ResponseWriter, r *http.Request) {
		cfg := o.Config().Slack
		if !cfg.Enabled || !cfg.SigningSecret.IsSet() {
			WriteError(w, r, protocol.CodeFeatureDisabled, "Slack integration is disabled.", nil)
			return
		}
		log := logging.FromContext(r.Context(), o.Logger)
		body, err := readRawBody(w, r, webhook.SlackMaxBodyBytes)
		if err != nil {
			WriteErrorFrom(w, r, o.Logger, err)
			return
		}
		if err := webhook.VerifySlack(cfg.SigningSecret, r.Header.Get("X-Slack-Request-Timestamp"),
			r.Header.Get("X-Slack-Signature"), body, o.now()); err != nil {
			log.WarnContext(r.Context(), "slack request rejected", logging.ErrCode(protocol.CodeSlackSignatureInvalid))
			WriteError(w, r, protocol.CodeSlackSignatureInvalid, "Invalid Slack signature.", nil)
			return
		}
		if _, err := webhook.ParseSlackForm(body); err != nil {
			WriteError(w, r, protocol.CodeAPIBadRequest, "Malformed slash command.", nil)
			return
		}
		id, err := webhook.NewMeetingID()
		if err != nil {
			WriteErrorFrom(w, r, o.Logger, err)
			return
		}
		link := publicLink(o.PublicURL(), "join", id)
		if link == "" {
			log.ErrorContext(r.Context(), "slack: server.public_url is not usable")
			WriteError(w, r, protocol.CodeServerUnavailable, "Server URL is not configured.", nil)
			return
		}
		h := w.Header()
		h.Set("Content-Type", "text/plain; charset=utf-8")
		h.Set("Cache-Control", "no-store")
		h.Set("X-Content-Type-Options", "nosniff")
		_, _ = io.WriteString(w, link)
	})
}
