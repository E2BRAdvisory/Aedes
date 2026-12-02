package config

import (
	"errors"
	"net/url"
	"regexp"
	"strings"
)

var (
	browserDSNKeyRe     = regexp.MustCompile(`^[A-Za-z0-9._~-]{1,128}$`)
	browserDSNSegmentRe = regexp.MustCompile(`^[A-Za-z0-9_~-][A-Za-z0-9._~-]{0,63}$`)
	browserDSNProjectRe = regexp.MustCompile(`^[0-9]{1,20}$`)
)

// browserDSNMaxLen bounds the value: it is served to every visitor.
const browserDSNMaxLen = 2048

// parseBrowserDSN checks observability.sentry.browser_dsn, the DSN that is shown to browsers, and returns
// it parsed. It accepts exactly what the web app's reporter can use: https://<public key>@<host>[:port]
// [/<path>...]/<numeric project id>, with no secret key (the deprecated "key:secret" form), query or
// fragment. The error text never contains any part of the value.
func parseBrowserDSN(raw string) (*url.URL, error) {
	if len(raw) > browserDSNMaxLen || strings.TrimSpace(raw) != raw || strings.ContainsAny(raw, " \t\r\n") {
		return nil, errors.New("must be a single https URL without spaces")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || strings.Contains(u.Host, "*") || u.User == nil {
		return nil, errors.New("must look like https://<public-key>@<host>/<project-id>")
	}
	if _, hasSecret := u.User.Password(); hasSecret {
		return nil, errors.New("must not carry a secret key: only the public key belongs in a browser DSN")
	}
	if !browserDSNKeyRe.MatchString(u.User.Username()) || u.RawQuery != "" || u.Fragment != "" || u.ForceQuery {
		return nil, errors.New("must be https://<public-key>@<host>/<project-id> without query or fragment")
	}
	segments := strings.Split(strings.TrimPrefix(u.EscapedPath(), "/"), "/")
	if last := segments[len(segments)-1]; !browserDSNProjectRe.MatchString(last) {
		return nil, errors.New("must end with the numeric project id")
	}
	for _, seg := range segments[:len(segments)-1] {
		if !browserDSNSegmentRe.MatchString(seg) || seg == ".." {
			return nil, errors.New("has a path segment that is not allowed")
		}
	}
	return u, nil
}

// checkBrowserDSN validates observability.sentry.browser_dsn; empty is valid (off). It also refuses the
// server DSN pasted into the browser key: DSN never leaves the server.
func checkBrowserDSN(s SentryConfig) error {
	if s.BrowserDSN == "" {
		return nil
	}
	if _, err := parseBrowserDSN(s.BrowserDSN); err != nil {
		return err
	}
	if s.DSN.Equal(s.BrowserDSN) {
		return errors.New("must not be the same value as observability.sentry.dsn: use a separate, public DSN for the browser")
	}
	return nil
}

// BrowserReport returns what the web app's error reporter may be told, and false while it is off or the
// value is unusable: observability.sentry.browser_dsn and the environment tag. It reads nothing else
// from the Sentry section, so DSN (the server's own, possibly with a secret key) cannot reach a browser
// through it. Load already rejects an invalid value; this check also protects a Config built by hand.
func (s SentryConfig) BrowserReport() (dsn, environment string, ok bool) {
	if s.BrowserDSN == "" || checkBrowserDSN(s) != nil {
		return "", "", false
	}
	if s.Environment != "" && !sentryEnvRe.MatchString(s.Environment) {
		return s.BrowserDSN, "", true
	}
	return s.BrowserDSN, s.Environment, true
}

// BrowserOrigin is the https://host[:port] the browser reporter posts to: the only origin the CSP opens
// for it (connect-src), and only while browser_dsn is set. Empty otherwise.
func (s SentryConfig) BrowserOrigin() string {
	dsn, _, ok := s.BrowserReport()
	if !ok {
		return ""
	}
	u, err := parseBrowserDSN(dsn)
	if err != nil {
		return ""
	}
	return "https://" + strings.ToLower(u.Host)
}
