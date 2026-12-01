// Package clean is a fixture for TestAIRevealGateDetects: secrets that are not an AI key may be revealed outside the AI
// path (a webhook secret, the auth secret): the gate reports nothing here.
package clean

import "github.com/E2BRAdvisory/aedes/backend/internal/config"

type holder struct{ Secret config.Secret }

func reveal(h holder, s config.Secret, m map[string]config.Secret) []string {
	return []string{h.Secret.Reveal(), s.Reveal(), m["x"].Reveal(), config.Secret("k").Reveal()}
}

// around: the other forms of reading, on secrets that are not an AI key.
func around(h holder, s config.Secret) {
	f := s.Reveal
	_ = f
	_ = config.Secret.Reveal(s)
	_ = config.Secret.Reveal(h.Secret)
	_ = string(h.Secret)
	_ = []byte(s)
	_ = s[0]
	_ = s[:1]
	_ = append([]byte(nil), s...)
	_ = copy(make([]byte, 2), h.Secret)
	for range s {
	}
}
