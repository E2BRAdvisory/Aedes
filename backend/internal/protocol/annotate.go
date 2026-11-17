package protocol

import (
	"errors"
	"math"
	"slices"
	"strconv"
)

// Screen-share annotation payloads (02 section 5.11). Coordinates are
// normalised to 0..1 over the letterboxed video.
//
// Sealable fields (stroke, point, shape, points, text, pos): when sealed the
// server checks the Sealed wrapper shape and the size (DefaultMessageMaxBytes;
// AnnotateShapeMaxBytes for shape and points) only; every rule below applies
// in plaintext only, and receivers apply it again after decryption. A plaintext
// body must also carry all its required members and may not be null. Structural fields (screenOwnerId, annotationId,
// drawerId, end) are always plaintext and always validated. A plaintext body is
// replaced by its canonical re-encoding after validation (unknown members
// dropped, text normalised).
//
// DrawerID and ClearAll are set by the hub: Validate clears them on client
// input, so a client can never choose who a drawing is attributed to. The one
// exception is the restore requests (ValidateRestore), where the owner names
// the drawer.

// Annotation limits.
const (
	AnnotateShapesMax       = 500  // shapes stored per room
	AnnotateTextsMax        = 200  // texts stored per room
	AnnotateShapePointsMax  = 2048 // points of a shape
	AnnotateStrokePointsMax = 128  // points of a stroke
	AnnotateWidthMin        = 0.001
	AnnotateWidthMax        = 0.05
	AnnotateBoxWidthMin     = 0.15
	AnnotateBoxWidthMax     = 0.8
	AnnotateTextMaxLen      = 1000 // code points
)

// Members a plaintext body must carry (a missing member would read as its zero
// value): every member of 02 section 5.11 that is not marked optional there.
var (
	pointKeys  = []string{"x", "y"}
	strokeKeys = []string{"points", "tool"}
	shapeKeys  = []string{"tool", "color", "width", "points"}
	textKeys   = []string{
		"text", "x", "y", "color", "fontSize", "bold", "italic", "underline", "strikethrough",
		"boxWidth", "textAlign", "backgroundColor", "rotation",
	}
)

// AnnotateFontSizes is the closed set of text font sizes. Read-only.
var AnnotateFontSizes = []int{12, 16, 20, 24, 32}

// AnnotateRotations is the closed set of text rotations, in degrees. Read-only.
var AnnotateRotations = []int{-45, -30, -15, 0, 15, 30, 45}

// StrokeTool is the tool of a live stroke.
type StrokeTool string

// Stroke tools.
const (
	StrokePen       StrokeTool = "pen"
	StrokeVanishing StrokeTool = "vanishing" // fades after 5 s client-side
)

// ShapeTool is the tool of a stored shape.
type ShapeTool string

// Shape tools.
const (
	ShapePencil      ShapeTool = "pencil"
	ShapeHighlighter ShapeTool = "highlighter"
	ShapeCircle      ShapeTool = "circle"
	ShapeRectangle   ShapeTool = "rectangle"
	ShapeDiamond     ShapeTool = "diamond"
	ShapeArrow       ShapeTool = "arrow"
)

// TextAlign is the alignment of a text annotation.
type TextAlign string

// Text alignments.
const (
	TextAlignLeft   TextAlign = "left"
	TextAlignCenter TextAlign = "center"
	TextAlignRight  TextAlign = "right"
)

// AnnotateTarget names the screen being annotated: the sharer's peerId.
type AnnotateTarget struct {
	ScreenOwnerID string `json:"screenOwnerId"`
}

func (t *AnnotateTarget) validateTarget(v *Validator) error {
	return v.UUIDv7("screenOwnerId", t.ScreenOwnerID)
}

// AnnotatePermissions lets the sharer allow or forbid drawing by others (C to S, S to all).
type AnnotatePermissions struct {
	AnnotateTarget `tstype:",extends"`
	Allowed        bool `json:"allowed"`
}

// Validate checks screenOwnerId.
func (p *AnnotatePermissions) Validate(v *Validator) error { return p.validateTarget(v) }

// StrokeBody is a live stroke: relayed, never stored.
type StrokeBody struct {
	Points []Point    `json:"points"`          // 1..128
	Tool   StrokeTool `json:"tool"`            // pen | vanishing
	Color  string     `json:"color,omitempty"` // #rrggbb
	Width  float64    `json:"width,omitempty"` // 0.001..0.05; absent and 0 are the same
}

// Validate checks tool, optional color and width, and 1..128 points in [0,1].
func (b *StrokeBody) Validate(v *Validator) error {
	if b.Tool != StrokePen && b.Tool != StrokeVanishing {
		return v.Fail("tool", "value not allowed")
	}
	if b.Color != "" {
		if err := v.HexColor("color", b.Color); err != nil {
			return err
		}
	}
	if b.Width != 0 {
		if err := v.Float("width", b.Width, AnnotateWidthMin, AnnotateWidthMax); err != nil {
			return err
		}
	}
	return validateUnitPoints(v, "points", b.Points, 1, AnnotateStrokePointsMax)
}

// AnnotateStroke is a live stroke segment (C to S, S to all).
type AnnotateStroke struct {
	AnnotateTarget `tstype:",extends"`
	Stroke         Sealable `json:"stroke" tstype:"Sealable<StrokeBody>"`
	End            bool     `json:"end"`
	DrawerID       string   `json:"drawerId,omitempty"` // S to C only
}

// Validate checks screenOwnerId and the stroke; DrawerID is cleared.
func (a *AnnotateStroke) Validate(v *Validator) error {
	a.DrawerID = ""
	if err := a.validateTarget(v); err != nil {
		return err
	}
	return sealableBody(v, "stroke", &a.Stroke, DefaultMessageMaxBytes, strokeKeys, (*StrokeBody).Validate)
}

// AnnotateLaser is the laser pointer position (C to S, S to all).
type AnnotateLaser struct {
	AnnotateTarget `tstype:",extends"`
	Point          Sealable `json:"point" tstype:"Sealable<Point>"` // Point | Sealed; the trail fades after 1 s client-side
	End            bool     `json:"end"`
	DrawerID       string   `json:"drawerId,omitempty"` // S to C only
}

// Validate checks screenOwnerId and that the plaintext point is in [0,1]; DrawerID is cleared.
func (a *AnnotateLaser) Validate(v *Validator) error {
	a.DrawerID = ""
	if err := a.validateTarget(v); err != nil {
		return err
	}
	return sealableBody(v, "point", &a.Point, DefaultMessageMaxBytes, pointKeys, validateUnitPoint)
}

// ShapeBody is a stored shape.
type ShapeBody struct {
	Tool   ShapeTool `json:"tool"`
	Color  string    `json:"color"`
	Width  float64   `json:"width"`
	Points []Point   `json:"points"` // 2..2048
}

// Validate checks tool, color, width and 2..2048 points in [0,1].
func (b *ShapeBody) Validate(v *Validator) error {
	switch b.Tool {
	case ShapePencil, ShapeHighlighter, ShapeCircle, ShapeRectangle, ShapeDiamond, ShapeArrow:
	default:
		return v.Fail("tool", "value not allowed")
	}
	if err := v.HexColor("color", b.Color); err != nil {
		return err
	}
	if err := v.Float("width", b.Width, AnnotateWidthMin, AnnotateWidthMax); err != nil {
		return err
	}
	return validateUnitPoints(v, "points", b.Points, 2, AnnotateShapePointsMax)
}

// AnnotateShapeCreate creates a stored shape (C to S, S to all). The same
// payload serves annotate.shape.restore, where the owner re-creates an erased
// shape on behalf of its drawer (ValidateRestore).
type AnnotateShapeCreate struct {
	AnnotateTarget `tstype:",extends"`
	AnnotationID   string   `json:"annotationId"`
	Shape          Sealable `json:"shape" tstype:"Sealable<ShapeBody>"`
	DrawerID       string   `json:"drawerId,omitempty"` // required for restore; S to C always set
}

// Validate checks a create request: screenOwnerId, annotationId and the shape;
// DrawerID is cleared (the hub sets it from the sender).
func (a *AnnotateShapeCreate) Validate(v *Validator) error {
	a.DrawerID = ""
	return a.validateBody(v)
}

// ValidateRestore checks a restore request: like Validate, and DrawerID is
// required and must be a peerId.
func (a *AnnotateShapeCreate) ValidateRestore(v *Validator) error {
	if err := v.UUIDv7("drawerId", a.DrawerID); err != nil {
		return err
	}
	return a.validateBody(v)
}

func (a *AnnotateShapeCreate) validateBody(v *Validator) error {
	if err := a.validateTarget(v); err != nil {
		return err
	}
	if err := v.AnnotationID("annotationId", a.AnnotationID); err != nil {
		return err
	}
	return sealableBody(v, "shape", &a.Shape, AnnotateShapeMaxBytes, shapeKeys, (*ShapeBody).Validate)
}

// AnnotateShapeMove replaces the points of a stored shape (C to S, S to all).
type AnnotateShapeMove struct {
	AnnotateTarget `tstype:",extends"`
	AnnotationID   string   `json:"annotationId"`
	Points         Sealable `json:"points" tstype:"Sealable<Point[]>"` // []Point | Sealed
}

// Validate checks the ids and, in plaintext, 2..2048 points in [0,1].
func (a *AnnotateShapeMove) Validate(v *Validator) error {
	if err := a.validateTarget(v); err != nil {
		return err
	}
	if err := v.AnnotationID("annotationId", a.AnnotationID); err != nil {
		return err
	}
	return sealableBody(v, "points", &a.Points, AnnotateShapeMaxBytes, nil, func(pts *[]Point, v *Validator) error {
		return validateUnitPoints(v, "", *pts, 2, AnnotateShapePointsMax)
	})
}

// AnnotateRef names one stored annotation (shape.delete, text.delete).
type AnnotateRef struct {
	AnnotateTarget `tstype:",extends"`
	AnnotationID   string `json:"annotationId"`
}

// Validate checks screenOwnerId and annotationId.
func (a *AnnotateRef) Validate(v *Validator) error {
	if err := a.validateTarget(v); err != nil {
		return err
	}
	return v.AnnotationID("annotationId", a.AnnotationID)
}

// AnnotateClear clears the annotations of a screen (shape.clear, text.clear).
type AnnotateClear struct {
	AnnotateTarget `tstype:",extends"`
	DrawerID       string `json:"drawerId,omitempty"` // S to C only
	ClearAll       bool   `json:"clearAll,omitempty"` // S to C only (shape.clear)
}

// Validate checks screenOwnerId; the server-set fields are cleared.
func (a *AnnotateClear) Validate(v *Validator) error {
	a.DrawerID, a.ClearAll = "", false
	return a.validateTarget(v)
}

// TextBody is a text annotation.
type TextBody struct {
	Text            string    `json:"text"` // 1..1000 code points (draft: 0..1000), multi-line
	X               float64   `json:"x"`
	Y               float64   `json:"y"`
	Color           string    `json:"color"`
	FontSize        int       `json:"fontSize" tstype:"12 | 16 | 20 | 24 | 32"`
	Bold            bool      `json:"bold"`
	Italic          bool      `json:"italic"`
	Underline       bool      `json:"underline"`
	Strikethrough   bool      `json:"strikethrough"`
	BoxWidth        float64   `json:"boxWidth"`
	TextAlign       TextAlign `json:"textAlign"`
	BackgroundColor string    `json:"backgroundColor"` // "transparent" or #rrggbb
	Rotation        int       `json:"rotation" tstype:"-45 | -30 | -15 | 0 | 15 | 30 | 45"`
}

// Validate checks a non-draft text body: 1..1000 code points. The text is
// normalised in place.
func (b *TextBody) Validate(v *Validator) error { return b.validate(v, 1) }

func (b *TextBody) validate(v *Validator, minLen int) error {
	var err error
	if b.Text, err = v.Text("text", b.Text, TextOpts{Min: minLen, Max: AnnotateTextMaxLen, Multiline: true}); err != nil {
		return err
	}
	if err := v.Float("x", b.X, 0, 1); err != nil {
		return err
	}
	if err := v.Float("y", b.Y, 0, 1); err != nil {
		return err
	}
	if err := v.HexColor("color", b.Color); err != nil {
		return err
	}
	if !slices.Contains(AnnotateFontSizes, b.FontSize) {
		return v.Fail("fontSize", "value not allowed")
	}
	if err := v.Float("boxWidth", b.BoxWidth, AnnotateBoxWidthMin, AnnotateBoxWidthMax); err != nil {
		return err
	}
	switch b.TextAlign {
	case TextAlignLeft, TextAlignCenter, TextAlignRight:
	default:
		return v.Fail("textAlign", "value not allowed")
	}
	if b.BackgroundColor != "transparent" {
		if err := v.HexColor("backgroundColor", b.BackgroundColor); err != nil {
			return err
		}
	}
	if !slices.Contains(AnnotateRotations, b.Rotation) {
		return v.Fail("rotation", "value not allowed")
	}
	return nil
}

// AnnotateText carries a text body: draft, create, restore and update.
type AnnotateText struct {
	AnnotateTarget `tstype:",extends"`
	AnnotationID   string   `json:"annotationId"`
	Text           Sealable `json:"text" tstype:"Sealable<TextBody>"`
	DrawerID       string   `json:"drawerId,omitempty"` // required for restore; S to C always set
}

// Validate checks create and update requests: ids and a text body of 1..1000
// code points. DrawerID is cleared (the hub sets it).
func (a *AnnotateText) Validate(v *Validator) error {
	a.DrawerID = ""
	return a.validateBody(v, 1)
}

// ValidateDraft checks annotate.text.draft: like Validate with 0..1000 code points.
func (a *AnnotateText) ValidateDraft(v *Validator) error {
	a.DrawerID = ""
	return a.validateBody(v, 0)
}

// ValidateRestore checks annotate.text.restore: like Validate, and DrawerID is
// required and must be a peerId.
func (a *AnnotateText) ValidateRestore(v *Validator) error {
	if err := v.UUIDv7("drawerId", a.DrawerID); err != nil {
		return err
	}
	return a.validateBody(v, 1)
}

func (a *AnnotateText) validateBody(v *Validator, minLen int) error {
	if err := a.validateTarget(v); err != nil {
		return err
	}
	if err := v.AnnotationID("annotationId", a.AnnotationID); err != nil {
		return err
	}
	return sealableBody(v, "text", &a.Text, DefaultMessageMaxBytes, textKeys, func(b *TextBody, v *Validator) error { return b.validate(v, minLen) })
}

// AnnotateTextMove moves a text annotation (C to S, S to all).
type AnnotateTextMove struct {
	AnnotateTarget `tstype:",extends"`
	AnnotationID   string   `json:"annotationId"`
	Pos            Sealable `json:"pos" tstype:"Sealable<Point>"` // Point | Sealed
}

// Validate checks the ids and, in plaintext, that pos is in [0,1].
func (a *AnnotateTextMove) Validate(v *Validator) error {
	if err := a.validateTarget(v); err != nil {
		return err
	}
	if err := v.AnnotationID("annotationId", a.AnnotationID); err != nil {
		return err
	}
	return sealableBody(v, "pos", &a.Pos, DefaultMessageMaxBytes, pointKeys, validateUnitPoint)
}

// StoredShape is a stored shape as replayed to late joiners (S to C).
type StoredShape struct {
	ScreenOwnerID string   `json:"screenOwnerId"`
	AnnotationID  string   `json:"annotationId"`
	DrawerID      string   `json:"drawerId"`
	Shape         Sealable `json:"shape" tstype:"Sealable<ShapeBody>"`
}

// StoredText is a stored text as replayed to late joiners (S to C).
type StoredText struct {
	ScreenOwnerID string   `json:"screenOwnerId"`
	AnnotationID  string   `json:"annotationId"`
	DrawerID      string   `json:"drawerId"`
	Text          Sealable `json:"text" tstype:"Sealable<TextBody>"`
}

// AnnotationsState is the replay of the stored annotations (S to C, in room.joined).
type AnnotationsState struct {
	Disabled []string      `json:"disabled"` // screenOwnerIds with annotations disabled for others
	Shapes   []StoredShape `json:"shapes"`
	Texts    []StoredText  `json:"texts"`
}

// validateUnitPoint checks that p is inside the unit square.
func validateUnitPoint(p *Point, v *Validator) error {
	if err := v.Float("x", p.X, 0, 1); err != nil {
		return err
	}
	return v.Float("y", p.Y, 0, 1)
}

// validateUnitPoints checks lo..hi points, each inside the unit square. name
// addresses the array ("" for the value itself).
func validateUnitPoints(v *Validator, name string, pts []Point, lo, hi int) error {
	if err := v.Count(name, len(pts), lo, hi); err != nil {
		return err
	}
	av := v
	if name != "" {
		av = v.At(name)
	}
	for i := range pts {
		if err := validateUnitPoint(&pts[i], av.AtIndex(i)); err != nil {
			return err
		}
	}
	return nil
}

// UnmarshalJSON decodes a point strictly, wherever one appears (laser point,
// text position, every element of a stroke, shape or move): a JSON object with
// exactly the members "x" and "y", each once, each a finite number. null, {}, a
// missing or null coordinate, an extra member, an array or a string are errors;
// without this a null or empty element would decode to the point (0,0). Only
// decoding is affected: the JSON emitted for a Point is unchanged.
func (p *Point) UnmarshalJSON(b []byte) error {
	errShape := errors.New("protocol: a point is exactly {\"x\":number,\"y\":number}")
	i := skipJSONSpace(b, 0)
	if i >= len(b) || b[i] != '{' {
		return errShape
	}
	i++
	var vals [2]float64
	var seen [2]bool
	for first := true; ; first = false {
		i = skipJSONSpace(b, i)
		if i >= len(b) {
			return errShape
		}
		if b[i] == '}' && first {
			return errShape
		}
		if !first {
			if b[i] != ',' {
				return errShape
			}
			i = skipJSONSpace(b, i+1)
		}
		if i+3 > len(b) || b[i] != '"' || b[i+2] != '"' || (b[i+1] != 'x' && b[i+1] != 'y') {
			return errShape
		}
		k := 0
		if b[i+1] == 'y' {
			k = 1
		}
		if seen[k] {
			return errShape
		}
		i = skipJSONSpace(b, i+3)
		if i >= len(b) || b[i] != ':' {
			return errShape
		}
		i = skipJSONSpace(b, i+1)
		start := i
		for i < len(b) && (b[i] == '-' || b[i] == '+' || b[i] == '.' || b[i] == 'e' || b[i] == 'E' || isDigit(b[i])) {
			i++
		}
		f, err := strconv.ParseFloat(string(b[start:i]), 64)
		if start == i || err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return errShape
		}
		vals[k], seen[k] = f, true
		if i = skipJSONSpace(b, i); i < len(b) && b[i] == '}' {
			i++
			break
		}
	}
	if !seen[0] || !seen[1] || skipJSONSpace(b, i) != len(b) {
		return errShape
	}
	p.X, p.Y = vals[0], vals[1]
	return nil
}

func skipJSONSpace(b []byte, i int) int {
	for i < len(b) && isJSONSpace(b[i]) {
		i++
	}
	return i
}

// Validate checks what 02 section 5.11 writes down for the replay: the three
// members are arrays, within the quotas AnnotateShapesMax and AnnotateTextsMax,
// every screen owner and drawer is a peerId, every annotation id matches
// AnnotationIDPattern, and every stored body is present.
func (a *AnnotationsState) Validate(v *Validator) error {
	if err := validateRequiredList(v, "disabled", a.Disabled == nil); err != nil {
		return err
	}
	for i, id := range a.Disabled {
		if err := v.At("disabled").AtIndex(i).UUIDv7("", id); err != nil {
			return err
		}
	}
	if err := validateRequiredList(v, "shapes", a.Shapes == nil); err != nil {
		return err
	}
	if err := v.Count("shapes", len(a.Shapes), 0, AnnotateShapesMax); err != nil {
		return err
	}
	for i := range a.Shapes {
		s := &a.Shapes[i]
		if err := validateStored(v.At("shapes").AtIndex(i), s.ScreenOwnerID, s.AnnotationID, s.DrawerID, "shape", s.Shape); err != nil {
			return err
		}
	}
	if err := validateRequiredList(v, "texts", a.Texts == nil); err != nil {
		return err
	}
	if err := v.Count("texts", len(a.Texts), 0, AnnotateTextsMax); err != nil {
		return err
	}
	for i := range a.Texts {
		t := &a.Texts[i]
		if err := validateStored(v.At("texts").AtIndex(i), t.ScreenOwnerID, t.AnnotationID, t.DrawerID, "text", t.Text); err != nil {
			return err
		}
	}
	return nil
}

// CheckInvariants adds the derived rule that every stored body is a well-formed
// Sealable within the limits of this package for its type (AnnotateShapeMaxBytes for
// a shape, DefaultMessageMaxBytes for a text, the structural limits of sealableBody).
// The content of a plaintext body is not looked at: it was validated when it was stored.
func (a *AnnotationsState) CheckInvariants(v *Validator) error {
	for i := range a.Shapes {
		if _, err := v.At("shapes").AtIndex(i).plainOrSealed("shape", a.Shapes[i].Shape, AnnotateShapeMaxBytes, CodeProtocolTooLarge, sealableBodyLimits); err != nil {
			return err
		}
	}
	for i := range a.Texts {
		if _, err := v.At("texts").AtIndex(i).plainOrSealed("text", a.Texts[i].Text, DefaultMessageMaxBytes, CodeProtocolTooLarge, sealableBodyLimits); err != nil {
			return err
		}
	}
	return nil
}

// validateStored checks the ids of a stored annotation and that its body is present.
func validateStored(v *Validator, screenOwnerID, annotationID, drawerID, bodyName string, body Sealable) error {
	if err := v.UUIDv7("screenOwnerId", screenOwnerID); err != nil {
		return err
	}
	if err := v.AnnotationID("annotationId", annotationID); err != nil {
		return err
	}
	if err := v.UUIDv7("drawerId", drawerID); err != nil {
		return err
	}
	if t := trimJSONSpace(body); len(t) == 0 || string(t) == "null" {
		return v.Fail(bodyName, "field is required")
	}
	return nil
}
