package protocol

import "strings"

// File metadata payloads (02 section 5.12). The file itself travels over
// DataChannels; these signaling messages let recipients whose channel is not
// open yet see the offer, and let the server enforce the name and size rules.

// File limits.
const (
	// FileNameMaxLen is the maximum length of a file name, in code points.
	FileNameMaxLen = 255
	// FileMimeMaxLen is the maximum length of a MIME type, in bytes.
	FileMimeMaxLen = 127
	// FileMaxBytesDefault is the default of features.fileTransfer.maxBytes (2 GiB).
	FileMaxBytesDefault int64 = 2 << 30
	// maxSafeInteger is 2^53-1, the largest integer a JSON number carries exactly in JavaScript.
	maxSafeInteger int64 = 1<<53 - 1
)

// fileNameForbidden are the characters a file name must not contain (parity with isValidFileName).
const fileNameForbidden = `\/?*|:"<>`

// isControl reports whether r is a C0 control, DEL or a C1 control.
func isControl(r rune) bool { return r < 0x20 || (r >= 0x7F && r <= 0x9F) }

// validFileName normalises name and applies the name rules: 1..255 code points,
// none of \ / ? * | : " < >, no control characters (rejected, not stripped).
// Bidi and zero-width characters are removed by the shared normalisation. The
// error has code file.invalid_name.
func validFileName(v *Validator, field, name string) (string, error) {
	for _, r := range name {
		if isControl(r) || strings.ContainsRune(fileNameForbidden, r) {
			return "", NewError(CodeFileInvalidName, v.pointer(field), "file name contains a forbidden character")
		}
	}
	out, err := v.Text(field, name, TextOpts{Min: 1, Max: FileNameMaxLen})
	if err != nil {
		return "", WithCode(err, CodeFileInvalidName)
	}
	return out, nil
}

// FileMeta is the authoritative description of a file offer (plaintext form of FileMetaMsg.Meta).
type FileMeta struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	Mime   string `json:"mime"`
	SHA256 bool   `json:"sha256,omitempty"` // the sender will provide a digest in the DataChannel file.done
}

// Validate checks the meta against FileMaxBytesDefault; see ValidateMax.
func (m *FileMeta) Validate(v *Validator) error { return m.ValidateMax(v, FileMaxBytesDefault) }

// ValidateMax checks the meta against the configured limit maxBytes
// (features.fileTransfer.maxBytes): name by validFileName (normalised in place,
// file.invalid_name), size 1..maxBytes (above it file.too_large), mime at most
// 127 printable ASCII characters (empty when the browser does not know it).
func (m *FileMeta) ValidateMax(v *Validator, maxBytes int64) error {
	var err error
	if m.Name, err = validFileName(v, "name", m.Name); err != nil {
		return err
	}
	if m.Size < 1 || m.Size > maxSafeInteger {
		return v.Fail("size", "size must be a positive integer")
	}
	if m.Size > maxBytes {
		return NewError(CodeFileTooLarge, v.pointer("size"), "file exceeds the size limit")
	}
	if len(m.Mime) > FileMimeMaxLen || !allBytes(m.Mime, func(c byte) bool { return c >= 0x20 && c < 0x7F }) {
		return v.Fail("mime", "invalid mime type")
	}
	return nil
}

// FileMetaMsg announces a file to its recipients (C to C, request).
//
// Meta is a FileMeta or a Sealed wrapper. Plaintext: name, size and mime rules
// of FileMeta (size against FileMaxBytesDefault; use ValidateMax for another
// limit); the field is replaced by its canonical re-encoding. Sealed: wrapper
// shape and size only. transferId is always plaintext and validated.
type FileMetaMsg struct {
	TransferID string   `json:"transferId"` // 32 hex
	Meta       Sealable `json:"meta" tstype:"Sealable<FileMeta>"`
}

// Validate checks the transfer id and the meta against FileMaxBytesDefault.
func (m *FileMetaMsg) Validate(v *Validator) error { return m.ValidateMax(v, FileMaxBytesDefault) }

// ValidateMax is Validate with a configured size limit.
func (m *FileMetaMsg) ValidateMax(v *Validator, maxBytes int64) error {
	if err := v.TransferID("transferId", m.TransferID); err != nil {
		return err
	}
	return sealableBody(v, "meta", &m.Meta, DefaultMaxMessageBytes, []string{"name", "size", "mime"}, func(b *FileMeta, v *Validator) error { return b.ValidateMax(v, maxBytes) })
}

// FileAbort is sent by the sender to cancel a transfer (C to C, event).
type FileAbort struct {
	TransferID string `json:"transferId"`
}

// Validate checks the transfer id.
func (a *FileAbort) Validate(v *Validator) error { return v.TransferID("transferId", a.TransferID) }

// FileReceiveAbort is sent by the receiver to cancel a transfer (C to C, event;
// targetPeerId = the sender, required).
type FileReceiveAbort struct {
	TransferID string `json:"transferId"`
}

// Validate checks the transfer id.
func (a *FileReceiveAbort) Validate(v *Validator) error {
	return v.TransferID("transferId", a.TransferID)
}
