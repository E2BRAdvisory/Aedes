// Package violation is a fixture for TestAIRevealGateDetects: it lies outside the AI path, so what it must not do is read
// the key of a provider or of a custom endpoint. Every line that ends in a `// want` comment is a call the gate must
// report, and it must report nothing else.
package violation

import (
	"github.com/E2BRAdvisory/aedes/backend/internal/ai"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
)

func keys(cfg config.AIConfig, p config.ProviderConfig, b config.BYOKConfig, c ai.BYOKCredentials, cc ai.ClientConfig, ptr *config.ProviderConfig) []string {
	return []string{
		p.APIKey.Reveal(),                                              // want
		cfg.Providers[0].APIKey.Reveal(),                               // want
		p.ExtraHeaders["X-Org-Token"].Reveal(),                         // want
		ptr.APIKey.Reveal(),                                            // want
		cfg.Providers[len(cfg.Providers)-1].ExtraHeaders["X"].Reveal(), // want
		c.Key.Reveal(),                                                 // want
		cc.APIKey.Reveal(),                                             // want
		(&c).Key.Reveal(),                                              // want
		string(b.DefaultHeaders["X"]),                                  // a plain string conversion is not a call of Reveal
	}
}

// around lists the ways to read a key without writing the call p.APIKey.Reveal(): the type system allows all of them.
func around(cfg config.AIConfig, p config.ProviderConfig, c ai.BYOKCredentials) {
	f := p.APIKey.Reveal // want
	_ = f
	g := config.Secret.Reveal // want
	_ = g
	_ = config.Secret.Reveal(p.APIKey)   // want
	_ = (*config.Secret).Reveal(&c.Key)  // want
	_ = string(p.APIKey)                 // want
	_ = []byte(cfg.Providers[0].APIKey)  // want
	_ = []rune(c.Key)                    // want
	_ = p.APIKey[0]                      // want
	_ = p.APIKey[:3]                     // want
	_ = string(p.ExtraHeaders["X"])      // want
	_ = string(config.Secret(p.ID))      // a conversion that makes a Secret from a string reads nothing
	_ = append([]byte(nil), p.APIKey...) // want
	_ = copy(make([]byte, 4), c.Key)     // want
	for range p.APIKey {                 // want
	}
}
