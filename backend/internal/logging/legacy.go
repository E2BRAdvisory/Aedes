package logging

// legacyAPIPaths is the closed list of MiroTalk-era routes ([04] LegacyError,
// R2): their error bodies carry the deprecated `error` mirror of `message`.
var legacyAPIPaths = map[string]struct{}{
	"/api/v1/stats": {}, "/api/v1/token": {}, "/api/v1/meetings": {},
	"/api/v1/meeting": {}, "/api/v1/join": {}, "/api/v1/activeRooms": {},
}

// IsLegacyAPIPath reports whether path is one of the legacy routes
// /api/v1/{stats,token,meetings,meeting,join,activeRooms}. The predicate lives
// in logging, next to the request-id accessor, because both api (D-09) and
// httpserver/middleware must use it and logging is the one package they share
// without making protocol (stdlib-only wire contract) carry HTTP routing.
func IsLegacyAPIPath(path string) bool {
	_, ok := legacyAPIPaths[path]
	return ok
}
