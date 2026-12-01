// Package aipath is a fixture for TestAIRevealGateDetects: the test treats its directory as the AI path, where only
// client.go (this file) may call Reveal.
package aipath

import "github.com/E2BRAdvisory/aedes/backend/internal/config"

// Bearer is what the client does with a key: it reveals it, once, to build the header of the request.
func Bearer(k config.Secret) string { return "Bearer " + k.Reveal() }

// Raw is the same through a conversion: the client may.
func Raw(k config.Secret) string { return string(k) }
