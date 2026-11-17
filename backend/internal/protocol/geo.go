package protocol

import "math"

// Geolocation payloads (02 section 5.14). A grant or denial is only delivered
// when the hub holds a matching pending request (geo.no_pending_request).

// Geolocation limits.
const (
	GeoAccuracyMaxMeters = 100000
)

// GeoDenyReason is why a geolocation request was not granted.
type GeoDenyReason string

// Geolocation deny reasons.
const (
	GeoDenied      GeoDenyReason = "denied"
	GeoUnavailable GeoDenyReason = "unavailable"
	GeoTimeout     GeoDenyReason = "timeout"
)

// GeoRequest asks a peer for its position (C to C; targetPeerId required).
type GeoRequest struct {
	RequestID string `json:"requestId"` // UUIDv7
}

// Validate checks that requestId is a UUIDv7.
func (r *GeoRequest) Validate(v *Validator) error { return v.UUIDv7("requestId", r.RequestID) }

// GeoPosition is a position fix (plaintext form of GeoGrant.Position).
type GeoPosition struct {
	Lat       float64  `json:"lat"`      // -90..90
	Lon       float64  `json:"lon"`      // -180..180
	Accuracy  float64  `json:"accuracy"` // metres, 0..100000
	Altitude  *float64 `json:"altitude,omitempty"`
	Timestamp int64    `json:"timestamp"` // unix ms (device clock)
}

// Validate checks the ranges. Altitude, when present, must be finite.
func (p *GeoPosition) Validate(v *Validator) error {
	if err := v.Float("lat", p.Lat, -90, 90); err != nil {
		return err
	}
	if err := v.Float("lon", p.Lon, -180, 180); err != nil {
		return err
	}
	if err := v.Float("accuracy", p.Accuracy, 0, GeoAccuracyMaxMeters); err != nil {
		return err
	}
	if p.Altitude != nil {
		if err := v.Float("altitude", *p.Altitude, -math.MaxFloat64, math.MaxFloat64); err != nil {
			return err
		}
	}
	return v.Int("timestamp", p.Timestamp, 0, maxSafeInteger)
}

// GeoGrant shares a position with the requester (C to C; targetPeerId = requester).
//
// Position is a GeoPosition or a Sealed wrapper. Plaintext: the ranges of
// GeoPosition; the field is replaced by its canonical re-encoding. Sealed:
// wrapper shape and size only. requestId is always plaintext and validated.
type GeoGrant struct {
	RequestID string   `json:"requestId"`
	Position  Sealable `json:"position" tstype:"Sealable<GeoPosition>"`
}

// Validate checks requestId and the position.
func (g *GeoGrant) Validate(v *Validator) error {
	if err := v.UUIDv7("requestId", g.RequestID); err != nil {
		return err
	}
	return sealableBody(v, "position", &g.Position, DefaultMessageMaxBytes, []string{"lat", "lon", "accuracy", "timestamp"}, (*GeoPosition).Validate)
}

// GeoDeny declines a geolocation request (C to C; targetPeerId = requester).
type GeoDeny struct {
	RequestID string        `json:"requestId"`
	Reason    GeoDenyReason `json:"reason"` // denied | unavailable | timeout
}

// Validate checks requestId and the reason.
func (d *GeoDeny) Validate(v *Validator) error {
	if err := v.UUIDv7("requestId", d.RequestID); err != nil {
		return err
	}
	return v.OneOf("reason", string(d.Reason), string(GeoDenied), string(GeoUnavailable), string(GeoTimeout))
}
