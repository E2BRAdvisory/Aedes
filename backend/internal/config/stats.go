package config

import (
	"net/url"
	"strings"
)

// Analytics returns the Umami script URL and website id that may be shown to browsers, and false
// when the integration is off or incomplete: stats.enabled, a UUID website id and an http(s) script
// URL with a host, without credentials or fragment. Load already rejects an invalid enabled block;
// this check also protects code that holds a Config built by hand.
func (s StatsConfig) Analytics() (src, id string, ok bool) {
	if !s.Enabled || !umamiIDRe.MatchString(s.WebsiteID) {
		return "", "", false
	}
	u, err := url.Parse(s.Src)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil || u.Fragment != "" || strings.Contains(u.Host, "*") {
		return "", "", false
	}
	return s.Src, s.WebsiteID, true
}

// AnalyticsOrigin is the scheme://host[:port] of the Umami script: the only origin the CSP opens
// (script-src and connect-src) and only while the integration is on. Empty otherwise.
func (s StatsConfig) AnalyticsOrigin() string {
	src, _, ok := s.Analytics()
	if !ok {
		return ""
	}
	u, err := url.Parse(src)
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
}
