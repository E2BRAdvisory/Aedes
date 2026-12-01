package ai

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"

	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

// Transcribe capability ([03] 5.3): validation of one audio segment, the upstream call and
// the hallucination filter.
//
// Privacy: the audio and the transcript are never logged, not even at debug level (this file
// has no logger), and are not kept past the call: the decoded audio buffer owned by this file
// is cleared when the call returns. The multipart copy made by Client.Transcribe is bounded
// by the request and garbage once it returns. No temporary file is ever written.

const (
	// DefaultTranscribeTimeout is transcribe.timeout_seconds when the configuration has none.
	DefaultTranscribeTimeout = 30 * time.Second
	// TranscribeMaxAudioBytes is the hard cap of the audio of one segment (25 MiB, REST).
	TranscribeMaxAudioBytes int64 = 25 << 20
	// WeakPhraseNoSpeechProb is the mean no_speech_prob from which a short phrase that is
	// also a plausible utterance ("thank you", "bye") counts as a hallucination when the
	// upstream returned segments.
	//
	// Decision (deviation from [03] 5.3 step 2): the spec drops these phrases whenever they
	// match. Here they are dropped only when the upstream gave no segments to judge by, or the
	// mean no_speech_prob is at least this value, so a clear "grazie" is not lost. The
	// repetition rule uses the same gate. config.HallucinationFilter has no field for a third
	// threshold and the schema is not changed, so this stays a constant.
	WeakPhraseNoSpeechProb = 0.3
	// DefaultTranscribeConcurrency is the default cap of in-flight transcriptions.
	DefaultTranscribeConcurrency = 4

	transcribeBytesPerSecond = 192 << 10
	transcribeBytesSlack     = 512 << 10
)

// Filter rules, the label values of aedes_ai_transcriptions_filtered_total.
const (
	FilterRulePhrase   = "phrase"
	FilterRuleSegments = "segments"
	FilterRuleEmpty    = "empty"
)

// strongPhrases are normalised (see filterKey) phantom phrases that speech models produce on
// silence or music and that nobody says as a whole utterance: dropped on a match.
var strongPhrases = []string{
	// en
	"thanks for watching", "thank you for watching", "thank you so much for watching", "please subscribe",
	"subtitles by the amara org community", "subtitles by the amaraorg community", "amara org", "like and subscribe",
	"see you in the next video",
	// it
	"sottotitoli creati dalla comunita amara org", "sottotitoli e revisione a cura di qtss", "grazie per la visione",
	"iscriviti al canale",
	// es
	"subtitulos realizados por la comunidad de amara org", "gracias por ver el video", "suscribete",
	// fr
	"sous titres realises par la communaute damara org", "sous titrage st 501", "merci davoir regarde cette video",
	"abonnez vous",
	// de
	"untertitel der amara org community", "untertitel im auftrag des zdf fur funk 2017", "danke furs zuschauen",
	// pt
	"legendas pela comunidade amara org", "obrigado por assistir",
	// nl, ru, ja, zh
	"ondertiteld door de amara org gemeenschap", "dank u wel voor het kijken",
	"субтитры сделал dimatorzok", "редактор субтитров а семкин корректор а егорова",
	"ご視聴ありがとうございました", "ご視聴ありがとうございます", "チャンネル登録をお願いします", "请不吝点赞订阅转发打赏支持明镜与点点栏目",
	"字幕由amaraorg社群提供",
}

// weakPhrases are phrases that people do say: dropped on a match only when nothing contradicts
// the hallucination (no segments to look at, or a no_speech_prob of WeakPhraseNoSpeechProb or
// more), so that a clear "thank you" at the end of a meeting survives.
var weakPhrases = []string{
	"see you next time", "alla prossima", "продолжение следует", "to be continued", "thank you", "thanks", "bye", "bye bye", "goodbye", "you",
	"grazie", "grazie mille", "ciao", "arrivederci",
	"gracias", "adios", "merci", "au revoir", "danke", "tschuss", "obrigado", "tchau", "dank je", "spasibo", "спасибо",
	"ありがとう", "谢谢", "谢谢大家", "감사합니다",
}

// Hallucination decides whether a transcript is a phantom. It is immutable after
// NewHallucination and safe for concurrent use.
type Hallucination struct {
	enabled     bool
	strong      []string
	weak        []string
	noSpeechMax float64
	logprobMin  float64
}

// NewHallucination builds the filter from the configuration: the built-in phrase tables plus
// cfg.Phrases (operator phrases count as strong) and the two segment thresholds. A zero
// threshold pair is not special: the loaded configuration always carries the defaults.
func NewHallucination(cfg config.HallucinationFilter) *Hallucination {
	h := &Hallucination{enabled: cfg.Enabled, noSpeechMax: cfg.NoSpeechProbThreshold, logprobMin: cfg.AvgLogprobThreshold}
	h.strong = appendKeys(nil, strongPhrases)
	h.strong = appendKeys(h.strong, cfg.Phrases)
	h.weak = appendKeys(nil, weakPhrases)
	return h
}

func appendKeys(dst, phrases []string) []string {
	for _, p := range phrases {
		if k := filterKey(p); k != "" {
			dst = append(dst, k)
		}
	}
	return dst
}

// filterKey is the comparison form of a phrase: NFKC, lower case, letters and digits only
// (accents are folded for Latin text so that "grazie per la visione" matches either way).
func filterKey(s string) string {
	s = norm.NFKC.String(s)
	var b strings.Builder
	for _, r := range norm.NFD.String(strings.ToLower(s)) {
		switch {
		case unicode.Is(unicode.Mn, r) && r < 0x0370: // combining marks of Latin text; kana/Hangul keep theirs
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			b.WriteRune(r)
		}
	}
	return norm.NFC.String(b.String())
}

// Check reports whether the transcript is a hallucination and which rule fired (one of the
// FilterRule constants). With the filter disabled only the empty-text rule applies.
func (h *Hallucination) Check(text string, segs []TranscriptSegment) (bool, string) {
	if strings.TrimSpace(text) == "" {
		return true, FilterRuleEmpty
	}
	if !h.enabled {
		return false, ""
	}
	var meanNS, meanLP float64
	if len(segs) > 0 {
		for _, s := range segs {
			meanNS += s.NoSpeechProb
			meanLP += s.AvgLogprob
		}
		meanNS /= float64(len(segs))
		meanLP /= float64(len(segs))
	}
	key := filterKey(text)
	if key == "" { // only punctuation or symbols
		return true, FilterRuleEmpty
	}
	for _, p := range h.strong {
		if repeats(key, p, 1) {
			return true, FilterRulePhrase
		}
	}
	weakOK := len(segs) == 0 || meanNS >= WeakPhraseNoSpeechProb
	if weakOK {
		for _, p := range h.weak {
			if repeats(key, p, 1) && key == p || repeats(key, p, 3) {
				return true, FilterRulePhrase
			}
		}
	}
	if weakOK && wordRepetition(text) {
		return true, FilterRulePhrase
	}
	if len(segs) > 0 && meanNS > h.noSpeechMax && meanLP < h.logprobMin {
		return true, FilterRuleSegments
	}
	return false, ""
}

// repeats reports whether key is phrase repeated n times, n >= minN (n = 1 is equality).
func repeats(key, phrase string, minN int) bool {
	if phrase == "" || len(key) < len(phrase) || len(key)%len(phrase) != 0 {
		return false
	}
	n := len(key) / len(phrase)
	if n < minN {
		return false
	}
	return key == strings.Repeat(phrase, n)
}

// wordRepetition reports whether the words of text are a group of 1 to 4 words repeated at
// least wordLoopMin times with nothing else: the loop a decoder falls into on noise. It is only
// consulted when nothing contradicts the hallucination (see Check).
// wordLoopMin is the number of consecutive repeats of one group of words that counts as a loop.
const wordLoopMin = 8

func wordRepetition(text string) bool {
	words := strings.Fields(text)
	for i, w := range words {
		words[i] = filterKey(w)
	}
	n := len(words)
	for p := 1; p <= 4 && n >= wordLoopMin*p; p++ {
		if n%p != 0 || words[0] == "" {
			continue
		}
		ok := true
		for i := p; i < n; i++ {
			if words[i] != words[i%p] {
				ok = false
				break
			}
		}
		if ok {
			return true
		}
	}
	return false
}

// ---------------------------------------------------------------------------------------------
// Audio validation

// sniffAudio returns the canonical MIME type of the container that the first bytes announce:
// EBML (webm), OggS, ftyp (mp4), ID3 or an MPEG audio frame sync (mpeg), RIFF....WAVE (wav).
func sniffAudio(b []byte) string {
	switch {
	case len(b) >= 4 && b[0] == 0x1A && b[1] == 0x45 && b[2] == 0xDF && b[3] == 0xA3:
		return "audio/webm"
	case len(b) >= 4 && string(b[:4]) == "OggS":
		return "audio/ogg"
	case len(b) >= 12 && string(b[4:8]) == "ftyp" && audioBrands[string(b[8:12])]:
		return "audio/mp4"
	case len(b) >= 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WAVE":
		return "audio/wav"
	case len(b) >= 3 && string(b[:3]) == "ID3":
		return "audio/mpeg"
	case mpegStream(b):
		return "audio/mpeg"
	}
	return ""
}

// audioBrands are the ftyp major brands of audio and generic ISO/3GPP files that MediaRecorder
// and common encoders write; image and QuickTime brands (heic, avif, "qt  ") are refused.
var audioBrands = map[string]bool{
	"M4A ": true, "M4B ": true, "M4P ": true, "isom": true, "iso2": true, "iso4": true, "iso5": true, "iso6": true,
	"mp41": true, "mp42": true, "dash": true, "3gp4": true, "3gp5": true, "3gp6": true, "3g2a": true, "f4a ": true, "3gp7": true, "3g2b": true, "3g2c": true,
}

var (
	mpegBitrates = [3][2][16]int{ // [layer I,II,III][MPEG1, MPEG2/2.5]
		{{0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0}, {0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0}},
		{{0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0}, {0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0}},
		{{0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0}, {0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0}},
	}
	mpegRates = [4][3]int{{11025, 12000, 8000}, {}, {22050, 24000, 16000}, {44100, 48000, 32000}} // by version bits
)

// mpegFrameLen validates an MPEG audio frame header at b[0:4] and returns the frame length.
func mpegFrameLen(b []byte) (int, bool) {
	if len(b) < 4 || b[0] != 0xFF || b[1]&0xE0 != 0xE0 {
		return 0, false
	}
	ver, layerBits := int(b[1]>>3)&3, int(b[1]>>1)&3
	br, srIdx, pad := int(b[2]>>4), int(b[2]>>2)&3, int(b[2]>>1)&1
	if ver == 1 || layerBits == 0 || br == 0 || br == 15 || srIdx == 3 {
		return 0, false
	}
	layer := 3 - layerBits // 0 = I, 1 = II, 2 = III
	v := 1
	if ver == 3 {
		v = 0
	}
	kbps, rate := mpegBitrates[layer][v][br], mpegRates[ver][srIdx]
	switch {
	case layer == 0:
		return (12*kbps*1000/rate + pad) * 4, true
	case layer == 2 && v == 1:
		return 72*kbps*1000/rate + pad, true
	}
	return 144*kbps*1000/rate + pad, true
}

// mpegStream accepts a stream that starts with a valid frame header and, when the bytes reach
// that far, a second sync where the first frame ends.
func mpegStream(b []byte) bool {
	n, ok := mpegFrameLen(b)
	if !ok || n < 4 {
		return false
	}
	if len(b) >= n+4 {
		_, ok = mpegFrameLen(b[n:])
		return ok
	}
	return true
}

// canonicalAudioMIME maps a declared type (parameters allowed, "audio/x-wav" alias) to the one
// the server forwards, or "" when it is not in protocol.TranscribeMimeTypes.
func canonicalAudioMIME(declared string) string {
	base := strings.ToLower(strings.TrimSpace(declared))
	if i := strings.IndexByte(base, ';'); i >= 0 {
		base = strings.TrimSpace(base[:i])
	}
	for _, m := range protocol.TranscribeMimeTypes {
		if m == base {
			if base == "audio/x-wav" {
				return "audio/wav"
			}
			return base
		}
	}
	return ""
}

// wavDuration returns the duration of a canonical PCM WAV from its fmt and data chunks. It
// reports false when the header cannot be read or the data size is a streaming placeholder.
func wavDuration(b []byte) (time.Duration, bool) {
	var byteRate uint32
	for off := 12; off+8 <= len(b); {
		id, size := string(b[off:off+4]), binary.LittleEndian.Uint32(b[off+4:off+8])
		body := off + 8
		switch id {
		case "fmt ":
			if size < 16 || body+16 > len(b) {
				return 0, false
			}
			byteRate = binary.LittleEndian.Uint32(b[body+8 : body+12])
		case "data":
			if byteRate == 0 {
				return 0, false
			}
			// A header can lie about the size: judge by the larger of the declared size and the
			// bytes that are really there, so a false header cannot hide a long recording.
			n := int64(size)
			if real := int64(len(b) - body); real > n || size == 0xFFFFFFFF {
				n = real
			}
			return time.Duration(float64(n) / float64(byteRate) * float64(time.Second)), true
		}
		next := int64(body) + int64(size) + int64(size&1)
		if next > int64(len(b)) {
			return 0, false
		}
		off = int(next)
	}
	return 0, false
}

func badAudio(field, msg string) error {
	return protocol.NewError(protocol.CodeTranscribeBadAudio, field, msg)
}

// ---------------------------------------------------------------------------------------------
// Service

// TranscribeBackend is what the service needs from the gateway.
type TranscribeBackend interface {
	Transcribe(ctx context.Context, providerID string, req TranscribeRequest) (Transcript, error)
}

// TranscribeInput is one segment as the transport received it. Exactly one of Base64 (WS) and
// Audio (REST, already read under the byte limit) is set. The service never keeps either.
type TranscribeInput struct {
	Base64     string
	Audio      []byte
	MIMEType   string // as declared by the client; parameters allowed
	Language   string // as declared by the client; "" = use the configuration
	DurationMs int    // declared duration; 0 = unknown
	ProviderID string
	Model      string
	Meta       RequestMeta
}

// String, GoString and LogValue describe the input by sizes and type only: never the audio.
func (in TranscribeInput) String() string {
	return fmt.Sprintf("TranscribeInput{mime=%q base64_len=%d audio_len=%d duration_ms=%d}", in.MIMEType, len(in.Base64), len(in.Audio), in.DurationMs)
}

// GoString implements fmt.GoStringer (%#v).
func (in TranscribeInput) GoString() string { return in.String() }

// LogValue implements slog.LogValuer.
func (in TranscribeInput) LogValue() slog.Value {
	return slog.GroupValue(slog.String("mime", in.MIMEType), slog.Int("base64_len", len(in.Base64)),
		slog.Int("audio_len", len(in.Audio)), slog.Int("duration_ms", in.DurationMs))
}

// id3v2Size returns the size of a leading ID3v2 tag (header, body and footer if flagged), or 0
// when there is none or its declared size does not fit in b.
func id3v2Size(b []byte) int {
	if len(b) < 10 || string(b[:3]) != "ID3" {
		return 0
	}
	for _, c := range b[6:10] {
		if c&0x80 != 0 { // synchsafe: bit 7 must be clear
			return 0
		}
	}
	n := int(b[6])<<21 | int(b[7])<<14 | int(b[8])<<7 | int(b[9])
	n += 10
	if b[5]&0x10 != 0 {
		n += 10
	}
	if n > len(b) {
		return 0
	}
	return n
}

// audioReader reads the service's own decoded copy; the backend can drop it with the call.
type audioReader struct {
	b   []byte
	off int
}

func (r *audioReader) Read(p []byte) (int, error) {
	if r.off >= len(r.b) {
		return 0, io.EOF
	}
	n := copy(p, r.b[r.off:])
	r.off += n
	return n, nil
}

// strictBase64 accepts only the standard alphabet with canonical padding: no line breaks, no
// spaces, no URL-safe characters.
func strictBase64(s string) bool {
	if len(s) == 0 || len(s)%4 != 0 {
		return false
	}
	pad := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '+', c == '/':
			if pad > 0 {
				return false
			}
		case c == '=':
			pad++
			if pad > 2 || i < len(s)-2 {
				return false
			}
		default:
			return false
		}
	}
	return true
}

// TranscribeResult is the answer for the client (REST `{text, language, duration?, filtered}`,
// WS ack `{text, language}`).
type TranscribeResult struct {
	Text     string
	Language string
	Duration float64 // seconds, 0 when the upstream gave none
	Filtered bool
}

// TranscribeService validates a segment, calls the upstream and filters the answer.
type TranscribeService struct {
	backend    TranscribeBackend
	cfg        func() config.TranscribeCapability
	rate       *RateLimiter
	onFiltered func(rule string)
	cached     atomic.Pointer[filterCache]
	sem        chan struct{}
	limit      int
	shared     *TranscribeService // WithTranscribeSlotsOf
}

// TranscribeOption configures a TranscribeService.
type TranscribeOption func(*TranscribeService)

// WithTranscribeLimiter makes the service spend the per-peer transcribe bucket (the only one
// the matrix charges for this capability) once the cheap checks have passed and before the
// audio is decoded. Without it the caller must have charged the limiter itself.
func WithTranscribeLimiter(r *RateLimiter) TranscribeOption {
	return func(s *TranscribeService) { s.rate = r }
}

// WithTranscribeConcurrency sets how many transcriptions may be in flight at once, whatever
// the peer (default DefaultTranscribeConcurrency). The cap is global: a single peer can hold
// every slot with slow requests, so the limit of one request in flight per peer belongs to the
// handlers (P3-T11/T12), not to this service. Above it a call fails at once with
// server.busy instead of waiting.
func WithTranscribeConcurrency(n int) TranscribeOption {
	return func(s *TranscribeService) { s.limit = n }
}

// WithTranscribeSlotsOf makes the service share the cap of in-flight transcriptions of other (and its
// WithTranscribeConcurrency, which is then ignored): two services over the same gateway, one with the per-peer
// limiter (the WebSocket path) and one without (the REST endpoint, whose handler spends the bucket before it reads
// the audio), together never exceed the one cap towards the upstream.
func WithTranscribeSlotsOf(other *TranscribeService) TranscribeOption {
	return func(s *TranscribeService) { s.shared = other }
}

// WithFilteredHook sets a callback for the metric aedes_ai_transcriptions_filtered_total{rule}.
func WithFilteredHook(f func(rule string)) TranscribeOption {
	return func(s *TranscribeService) { s.onFiltered = f }
}

// NewTranscribeService returns a service over backend (a *Gateway). cfg is read on every call so
// that a reloaded configuration applies at once.
func NewTranscribeService(backend TranscribeBackend, cfg func() config.TranscribeCapability, opts ...TranscribeOption) *TranscribeService {
	s := &TranscribeService{backend: backend, cfg: cfg}
	n := DefaultTranscribeConcurrency
	for _, o := range opts {
		o(s)
	}
	if s.limit > 0 {
		n = s.limit
	}
	s.sem = make(chan struct{}, n)
	if s.shared != nil {
		s.sem = s.shared.sem
	}
	return s
}

type filterCache struct {
	cfg config.HallucinationFilter
	h   *Hallucination
}

// filter returns the filter for cfg, rebuilt only when the configuration changed.
func (s *TranscribeService) filter(cfg config.HallucinationFilter) *Hallucination {
	if c := s.cached.Load(); c != nil && c.cfg.Enabled == cfg.Enabled && c.cfg.NoSpeechProbThreshold == cfg.NoSpeechProbThreshold &&
		c.cfg.AvgLogprobThreshold == cfg.AvgLogprobThreshold && slices.Equal(c.cfg.Phrases, cfg.Phrases) {
		return c.h
	}
	c := &filterCache{cfg: config.HallucinationFilter{Enabled: cfg.Enabled, Phrases: slices.Clone(cfg.Phrases),
		NoSpeechProbThreshold: cfg.NoSpeechProbThreshold, AvgLogprobThreshold: cfg.AvgLogprobThreshold}, h: NewHallucination(cfg)}
	s.cached.Store(c)
	return c.h
}

// ProviderIDFor is the configured provider a segment naming providerID (or none) would go to, "" when the backend
// cannot say (a test double) or there is none. It is a label, never the caller's text.
func (s *TranscribeService) ProviderIDFor(providerID string) string {
	if b, ok := s.backend.(interface {
		ProviderIDFor(Capability, string) string
	}); ok {
		return b.ProviderIDFor(CapTranscribe, providerID)
	}
	return ""
}

// RateRefusal is returned when the limiter refuses; Decision carries the code and Retry-After.
type RateRefusal struct{ Decision RateDecision }

func (e *RateRefusal) Error() string { return "transcribe rate limited" }

// Transcribe runs one segment through the server's transcription provider.
func (s *TranscribeService) Transcribe(ctx context.Context, in TranscribeInput) (TranscribeResult, error) {
	return s.run(ctx, in, s.backend.Transcribe)
}

// TranscribeBYOK runs the segment through the client of the user's own provider (stateless
// pass-through; the caller closes c). The model must be given in in.Model.
func (s *TranscribeService) TranscribeBYOK(ctx context.Context, c *Client, in TranscribeInput) (TranscribeResult, error) {
	return s.run(ctx, in, func(ctx context.Context, _ string, req TranscribeRequest) (Transcript, error) {
		req.Meta.Capability = CapTranscribe
		return c.Transcribe(ctx, req)
	})
}

func (s *TranscribeService) run(ctx context.Context, in TranscribeInput, call func(context.Context, string, TranscribeRequest) (Transcript, error)) (TranscribeResult, error) {
	cfg := s.cfg()
	if !cfg.Enabled {
		return TranscribeResult{}, protocol.NewError(protocol.CodeTranscribeDisabled, "", "transcription is disabled")
	}
	if err := ctx.Err(); err != nil {
		return TranscribeResult{}, err
	}
	// Cheap checks first: nothing here touches the audio bytes.
	mimeType := canonicalAudioMIME(in.MIMEType)
	if mimeType == "" {
		return TranscribeResult{}, badAudio("mimeType", "audio type not supported")
	}
	lang, err := transcribeLanguage(in.Language, cfg.Language)
	if err != nil {
		return TranscribeResult{}, err
	}
	maxBytes := cfg.MaxAudioBytes
	if maxBytes <= 0 || maxBytes > TranscribeMaxAudioBytes {
		maxBytes = TranscribeMaxAudioBytes
	}
	if in.DurationMs < 0 || in.DurationMs > protocol.TranscribeDurationMaxMs {
		return TranscribeResult{}, badAudio("durationMs", "duration out of range")
	}
	if (in.Base64 == "") == (len(in.Audio) == 0) {
		return TranscribeResult{}, badAudio("audio", "audio is required")
	}
	if int64(base64.StdEncoding.DecodedLen(len(in.Base64))) > maxBytes+2 || int64(len(in.Audio)) > maxBytes {
		return TranscribeResult{}, protocol.NewError(protocol.CodeProtocolTooLarge, "audio", "audio too large")
	}
	if in.Base64 != "" && !strictBase64(in.Base64) {
		return TranscribeResult{}, badAudio("audio", "audio must be standard base64")
	}
	select { // global cap on in-flight transcriptions: N peers must not multiply the audio copies
	case s.sem <- struct{}{}:
		defer func() { <-s.sem }()
	default:
		return TranscribeResult{}, protocol.NewError(protocol.CodeServerBusy, "", "server busy")
	}
	if s.rate != nil {
		d := s.rate.Allow(RateRequest{Capability: config.AICapTranscribe, RoomID: in.Meta.RoomID, PeerID: in.Meta.PeerID})
		if !d.Allowed {
			return TranscribeResult{}, &RateRefusal{Decision: d}
		}
	}
	audio := in.Audio
	if in.Base64 != "" {
		audio = make([]byte, base64.StdEncoding.DecodedLen(len(in.Base64)))
		defer clear(audio)
		dec := base64.NewDecoder(base64.StdEncoding, strings.NewReader(in.Base64))
		n, err := io.ReadFull(dec, audio)
		if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, io.EOF) {
			return TranscribeResult{}, badAudio("audio", "audio must be standard base64")
		}
		var extra [1]byte
		if m, _ := dec.Read(extra[:]); m != 0 {
			return TranscribeResult{}, badAudio("audio", "audio must be standard base64")
		}
		audio = audio[:n]
	}
	if int64(len(audio)) > maxBytes {
		return TranscribeResult{}, protocol.NewError(protocol.CodeProtocolTooLarge, "audio", "audio too large")
	}
	if len(audio) == 0 {
		return TranscribeResult{}, badAudio("audio", "audio is empty")
	}
	if got := sniffAudio(audio); got != mimeType {
		return TranscribeResult{}, badAudio("mimeType", "audio does not match its type")
	}
	if mimeType != "audio/wav" && in.DurationMs > 0 {
		// Plausibility check for MediaRecorder segments, not a security limit: [03] gives no
		// bitrate ceiling, so 192 KiB per declared second (lossless ALAC in mp4 is about 172
		// KiB/s) plus 512 KiB of slack bounds what a short declared duration can carry. The
		// leading ID3v2 tag of an MP3 (cover art) is not counted. Without a declared duration,
		// and as the real ceiling, the byte cap above is the only limit for these containers.
		if int64(len(audio)-id3v2Size(audio)) > transcribeBytesPerSecond*int64((in.DurationMs+999)/1000)+transcribeBytesSlack {
			return TranscribeResult{}, badAudio("audio", "audio too large for its duration")
		}
	}
	if mimeType == "audio/wav" {
		if d, ok := wavDuration(audio); ok && d > time.Duration(protocol.TranscribeDurationMaxMs)*time.Millisecond {
			return TranscribeResult{}, badAudio("audio", "audio too long")
		}
	}

	timeout := time.Duration(cfg.TimeoutSeconds) * time.Second
	if timeout <= 0 {
		timeout = DefaultTranscribeTimeout
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	tr, err := call(cctx, in.ProviderID, TranscribeRequest{
		Audio: &audioReader{b: audio}, Size: int64(len(audio)), MIMEType: mimeType,
		Language: lang, Model: in.Model, Meta: in.Meta,
	})
	if err != nil {
		if cerr := ctx.Err(); cerr != nil {
			return TranscribeResult{}, cerr
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return TranscribeResult{}, &UpstreamError{Status: http.StatusGatewayTimeout, Code: protocol.CodeAIUpstreamTimeout}
		}
		return TranscribeResult{}, err
	}
	return s.finish(cfg, tr, lang)
}

func (s *TranscribeService) finish(cfg config.TranscribeCapability, tr Transcript, hint string) (TranscribeResult, error) {
	res := TranscribeResult{Language: resultLanguage(hint, tr.Language), Duration: cleanDuration(tr.Duration)}
	text, err := cleanTranscriptText(tr.Text)
	if err != nil {
		return TranscribeResult{}, &UpstreamError{Status: http.StatusOK, Code: protocol.CodeAIUpstreamBadResponse, Reason: ReasonMalformed}
	}
	filter := s.filter(cfg.HallucinationFilter)
	if drop, rule := filter.Check(text, tr.Segments); drop {
		res.Filtered = true
		if s.onFiltered != nil {
			s.onFiltered(rule)
		}
		return res, nil
	}
	res.Text = text
	return res, nil
}

// cleanTranscriptText cuts the upstream text to protocol.SpeechTextMaxLen code points and
// normalises it with the shared pipeline (multi-line, as captions are).
func cleanTranscriptText(s string) (string, error) {
	s = strings.ToValidUTF8(s, "")
	if utf8.RuneCountInString(s) > protocol.SpeechTextMaxLen*2 {
		s = string([]rune(s)[:protocol.SpeechTextMaxLen*2])
	}
	out, err := protocol.NormalizeText(s, protocol.TextOpts{Multiline: true, Max: protocol.TextMaxLen})
	if err != nil {
		return "", err
	}
	if r := []rune(out); len(r) > protocol.SpeechTextMaxLen {
		out = strings.TrimSpace(string(r[:protocol.SpeechTextMaxLen]))
	}
	return out, nil
}

func cleanDuration(d float64) float64 {
	if d != d || d < 0 || d > 24*3600 {
		return 0
	}
	return d
}

// transcribeLanguage validates the client's language (the catalogue shape) and reduces it to
// the primary subtag, which is what Whisper-style upstreams take; the configured language is
// the fallback and "" omits the parameter.
func transcribeLanguage(requested, configured string) (string, error) {
	if requested != "" {
		if !protocol.IsTranslateLangCode(requested) {
			return "", protocol.NewError(protocol.CodeProtocolInvalidPayload, "language", "invalid language code")
		}
		return primarySubtag(requested), nil
	}
	if configured != "" && protocol.IsTranslateLangCode(configured) {
		return primarySubtag(configured), nil
	}
	return "", nil
}

func primarySubtag(s string) string {
	if i := strings.IndexByte(s, '-'); i >= 0 {
		s = s[:i]
	}
	return strings.ToLower(s)
}

var languageNames = map[string]string{
	"english": "en", "italian": "it", "spanish": "es", "french": "fr", "german": "de", "portuguese": "pt",
	"dutch": "nl", "russian": "ru", "japanese": "ja", "chinese": "zh", "korean": "ko", "polish": "pl",
	"turkish": "tr", "arabic": "ar", "hindi": "hi", "ukrainian": "uk", "swedish": "sv",
}

// resultLanguage prefers the language the client asked for; otherwise the upstream's, as a
// code (Whisper answers with the English name).
func resultLanguage(hint, upstream string) string {
	if hint != "" {
		return hint
	}
	u := strings.ToLower(strings.TrimSpace(upstream))
	if c, ok := languageNames[u]; ok {
		return c
	}
	if protocol.IsTranslateLangCode(u) {
		return primarySubtag(u)
	}
	return ""
}

// ReadAudio reads a REST upload under the cap: at most limit bytes, and more is an error. It
// exists so that the handlers share the limit with the service.
func ReadAudio(r io.Reader, limit int64) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		clear(b)
		return nil, protocol.NewError(protocol.CodeProtocolTooLarge, "file", "audio too large")
	}
	return b, nil
}
