package aipath

import "github.com/E2BRAdvisory/aedes/backend/internal/config"

// Leaky is a file of the AI path that is not the client: it must not reveal anything.
func Leaky(k config.Secret) string {
	return k.Reveal() // want
}

// Around: the same reads without the call k.Reveal().
func Around(k config.Secret) {
	f := k.Reveal // want
	_ = f
	g := config.Secret.Reveal // want
	_ = g
	_ = config.Secret.Reveal(k)   // want
	_ = string(k)                 // want
	_ = []byte(k)                 // want
	_ = k[1]                      // want
	_ = k[:2]                     // want
	_ = append([]byte(nil), k...) // want
	_ = copy(make([]byte, 2), k)  // want
	_ = len(k)                    // the length is not the content
}
