package ai

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"math/rand"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/E2BRAdvisory/aedes/backend/internal/ai/aitest"
	"github.com/E2BRAdvisory/aedes/backend/internal/config"
	"github.com/E2BRAdvisory/aedes/backend/internal/protocol"
)

func t09aiFilterCfg() config.HallucinationFilter {
	return config.HallucinationFilter{Enabled: true, NoSpeechProbThreshold: 0.6, AvgLogprobThreshold: -0.4}
}

func t09aiSeg(ns, lp float64) []TranscriptSegment {
	return []TranscriptSegment{{Text: "x", NoSpeechProb: ns, AvgLogprob: lp}}
}

func TestHallucinationPhrases(t *testing.T) {
	h := NewHallucination(config.HallucinationFilter{Enabled: true, Phrases: []string{"Custom Phantom!"}, NoSpeechProbThreshold: 0.6, AvgLogprobThreshold: -0.4})
	good := t09aiSeg(0.02, -0.1)
	cases := []struct {
		name string
		text string
		segs []TranscriptSegment
		drop bool
		rule string
	}{
		{"empty", "", nil, true, FilterRuleEmpty},
		{"spaces", " \n\t ", good, true, FilterRuleEmpty},
		{"punctuation only", " ... ", good, true, FilterRuleEmpty},
		{"strong en", "Thanks for watching!", good, true, FilterRulePhrase},
		{"strong en repeated", "Thanks for watching. Thanks for watching.", good, true, FilterRulePhrase},
		{"amara", "Subtitles by the Amara.org community", good, true, FilterRulePhrase},
		{"strong it accents", "Sottotitoli creati dalla comunità Amara.org", good, true, FilterRulePhrase},
		{"strong es", "¡Suscríbete!", good, true, FilterRulePhrase},
		{"strong ja", "ご視聴ありがとうございました", good, true, FilterRulePhrase},
		{"weak ru now", "Продолжение следует...", nil, true, FilterRulePhrase},
		{"strong zh", "字幕由Amara.org社群提供", good, true, FilterRulePhrase},
		{"operator phrase", "custom phantom", good, true, FilterRulePhrase},
		{"weak without segments", "Thank you.", nil, true, FilterRulePhrase},
		{"weak with silence segments", "Grazie.", t09aiSeg(0.31, -0.1), true, FilterRulePhrase},
		{"weak legit speech kept", "Thank you.", good, false, ""},
		{"weak it legit kept", "Grazie mille", good, false, ""},
		{"weak at boundary 0.3", "Merci", t09aiSeg(0.3, -0.1), true, FilterRulePhrase},
		{"weak just below", "Merci", t09aiSeg(0.29, -0.1), false, ""},
		{"loop one word", strings.Repeat("so ", 8), nil, true, FilterRulePhrase},
		{"loop two words", strings.Repeat("yes please ", 8), nil, true, FilterRulePhrase},
		{"typical loop", strings.Repeat("thank you ", 10), nil, true, FilterRulePhrase},
		{"loop with unsure segments", strings.Repeat("so ", 8), t09aiSeg(0.5, -0.1), true, FilterRulePhrase},
		{"loop confident kept", strings.Repeat("so ", 8), good, false, ""},
		{"no no no no confident", "no no no no", good, false, ""},
		{"si si si si confident", "sì sì sì sì", good, false, ""},
		{"counting confident", strings.Repeat("uno due tre quattro ", 4), good, false, ""},
		{"counting no segments", strings.Repeat("uno due tre quattro ", 4), nil, false, ""},
		{"seven repeats no segments", strings.Repeat("no ", 7), nil, false, ""},
		{"three repeats only kept", "no no no", good, false, ""},
		{"short legit", "Yes.", good, false, ""},
		{"short legit ja", "はい", good, false, ""},
		{"sentence containing phrase", "Thank you for watching my dog do tricks, it was fun", good, false, ""},
		{"normal", "Let's move to the next agenda item", good, false, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			drop, rule := h.Check(c.text, c.segs)
			if drop != c.drop || rule != c.rule {
				t.Fatalf("Check(%q) = %v %q, want %v %q", c.text, drop, rule, c.drop, c.rule)
			}
		})
	}
}

func TestHallucinationSegmentThresholds(t *testing.T) {
	h := NewHallucination(t09aiFilterCfg())
	cases := []struct {
		name string
		segs []TranscriptSegment
		drop bool
	}{
		{"both beyond", t09aiSeg(0.61, -0.41), true},
		{"ns at threshold", t09aiSeg(0.6, -0.41), false},
		{"lp at threshold", t09aiSeg(0.61, -0.4), false},
		{"only ns", t09aiSeg(0.9, -0.1), false},
		{"only lp", t09aiSeg(0.1, -2), false},
		{"no segments", nil, false},
		{"mean of two", []TranscriptSegment{{NoSpeechProb: 0.9, AvgLogprob: -0.9}, {NoSpeechProb: 0.4, AvgLogprob: -0.1}}, true}, // 0.65, -0.5
		{"mean of two below", []TranscriptSegment{{NoSpeechProb: 0.9, AvgLogprob: -0.9}, {NoSpeechProb: 0.1, AvgLogprob: -0.1}}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			drop, rule := h.Check("a perfectly ordinary sentence here", c.segs)
			if drop != c.drop || (drop && rule != FilterRuleSegments) {
				t.Fatalf("drop=%v rule=%q", drop, rule)
			}
		})
	}
	off := NewHallucination(config.HallucinationFilter{Enabled: false, NoSpeechProbThreshold: 0.6, AvgLogprobThreshold: -0.4})
	if drop, _ := off.Check("thanks for watching", t09aiSeg(0.99, -5)); drop {
		t.Fatal("disabled filter dropped")
	}
	if drop, rule := off.Check("  ", nil); !drop || rule != FilterRuleEmpty {
		t.Fatal("empty text is dropped even with the filter off")
	}
	custom := NewHallucination(config.HallucinationFilter{Enabled: true, NoSpeechProbThreshold: 0.2, AvgLogprobThreshold: -0.1})
	if drop, _ := custom.Check("ordinary talk goes on", t09aiSeg(0.3, -0.2)); !drop {
		t.Fatal("custom thresholds ignored")
	}
}

// ---- audio fixtures

func t09aiWAV(seconds int) []byte {
	const rate = 16000
	data := uint32(seconds * rate * 2) // #nosec G115 -- test fixture, small values
	var b bytes.Buffer
	b.WriteString("RIFF")
	_ = binary.Write(&b, binary.LittleEndian, 36+data)
	b.WriteString("WAVEfmt ")
	_ = binary.Write(&b, binary.LittleEndian, uint32(16))
	_ = binary.Write(&b, binary.LittleEndian, uint16(1))
	_ = binary.Write(&b, binary.LittleEndian, uint16(1))
	_ = binary.Write(&b, binary.LittleEndian, uint32(rate))
	_ = binary.Write(&b, binary.LittleEndian, uint32(rate*2))
	_ = binary.Write(&b, binary.LittleEndian, uint16(2))
	_ = binary.Write(&b, binary.LittleEndian, uint16(16))
	b.WriteString("data")
	_ = binary.Write(&b, binary.LittleEndian, data)
	b.Write(make([]byte, 64)) // the data itself is not needed by the parser
	return b.Bytes()
}

var t09aiAudio = map[string][]byte{
	"audio/webm": append([]byte{0x1A, 0x45, 0xDF, 0xA3}, make([]byte, 40)...),
	"audio/ogg":  append([]byte("OggS"), make([]byte, 40)...),
	"audio/mp4":  append([]byte{0, 0, 0, 0x20}, append([]byte("ftypisom"), make([]byte, 40)...)...),
	"audio/mpeg": append([]byte("ID3"), make([]byte, 40)...),
	"audio/wav":  t09aiWAV(1),
}

type t09aiBackend struct {
	calls int
	got   TranscribeRequest
	audio []byte
	tr    Transcript
	err   error
	block bool
}

func (b *t09aiBackend) Transcribe(ctx context.Context, _ string, req TranscribeRequest) (Transcript, error) {
	b.calls++
	b.got = req
	b.audio, _ = readAll(req.Audio)
	if b.block {
		<-ctx.Done()
		return Transcript{}, ctx.Err()
	}
	return b.tr, b.err
}

func readAll(r interface{ Read([]byte) (int, error) }) ([]byte, error) {
	var buf bytes.Buffer
	_, err := buf.ReadFrom(readerFunc(r.Read))
	return buf.Bytes(), err
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

func t09aiCfg() config.TranscribeCapability {
	return config.TranscribeCapability{
		CapabilityBase: config.CapabilityBase{Enabled: true}, MaxAudioBytes: 1 << 20, TimeoutSeconds: 30,
		HallucinationFilter: t09aiFilterCfg(),
	}
}

func t09aiService(b TranscribeBackend, mut func(*config.TranscribeCapability), opts ...TranscribeOption) *TranscribeService {
	cfg := t09aiCfg()
	if mut != nil {
		mut(&cfg)
	}
	return NewTranscribeService(b, func() config.TranscribeCapability { return cfg }, opts...)
}

func t09aiB64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func TestTranscribeValidation(t *testing.T) {
	webm := t09aiAudio["audio/webm"]
	longWAV := t09aiWAV(31)
	cases := []struct {
		name string
		in   TranscribeInput
		mut  func(*config.TranscribeCapability)
		want protocol.ErrorCode
	}{
		{"disabled", TranscribeInput{Base64: t09aiB64(webm), MIMEType: "audio/webm"}, func(c *config.TranscribeCapability) { c.Enabled = false }, protocol.CodeTranscribeDisabled},
		{"mime not allowed", TranscribeInput{Base64: t09aiB64(webm), MIMEType: "audio/flac"}, nil, protocol.CodeTranscribeBadAudio},
		{"mime empty", TranscribeInput{Base64: t09aiB64(webm)}, nil, protocol.CodeTranscribeBadAudio},
		{"mime vs magic", TranscribeInput{Base64: t09aiB64(webm), MIMEType: "audio/ogg"}, nil, protocol.CodeTranscribeBadAudio},
		{"junk bytes", TranscribeInput{Base64: t09aiB64([]byte("not audio at all, really")), MIMEType: "audio/webm"}, nil, protocol.CodeTranscribeBadAudio},
		{"bad base64", TranscribeInput{Base64: "@@@@", MIMEType: "audio/webm"}, nil, protocol.CodeTranscribeBadAudio},
		{"no audio", TranscribeInput{MIMEType: "audio/webm"}, nil, protocol.CodeTranscribeBadAudio},
		{"both inputs", TranscribeInput{Base64: t09aiB64(webm), Audio: webm, MIMEType: "audio/webm"}, nil, protocol.CodeTranscribeBadAudio},
		{"too large", TranscribeInput{Audio: append(append([]byte{}, webm...), make([]byte, 200)...), MIMEType: "audio/webm"}, func(c *config.TranscribeCapability) { c.MaxAudioBytes = 100 }, protocol.CodeProtocolTooLarge},
		{"duration declared", TranscribeInput{Audio: webm, MIMEType: "audio/webm", DurationMs: 30001}, nil, protocol.CodeTranscribeBadAudio},
		{"wav too long", TranscribeInput{Audio: longWAV, MIMEType: "audio/wav"}, nil, protocol.CodeTranscribeBadAudio},
		{"bad language", TranscribeInput{Audio: webm, MIMEType: "audio/webm", Language: "en_US;x"}, nil, protocol.CodeProtocolInvalidPayload},
		{"language injection", TranscribeInput{Audio: webm, MIMEType: "audio/webm", Language: "en\r\nX: y"}, nil, protocol.CodeProtocolInvalidPayload},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			b := &t09aiBackend{}
			_, err := t09aiService(b, c.mut).Transcribe(context.Background(), c.in)
			if protocol.CodeOf(err) != c.want {
				t.Fatalf("err = %v (%q), want %q", err, protocol.CodeOf(err), c.want)
			}
			if b.calls != 0 {
				t.Fatal("the upstream was called")
			}
		})
	}
}

func TestTranscribeAcceptsEachContainer(t *testing.T) {
	for mt, audio := range t09aiAudio {
		for _, declared := range []string{mt, strings.ToUpper(mt), mt + ";codecs=opus"} {
			b := &t09aiBackend{tr: Transcript{Text: "hello there", Language: "english"}}
			res, err := t09aiService(b, nil).Transcribe(context.Background(), TranscribeInput{Base64: t09aiB64(audio), MIMEType: declared, Language: "pt-BR"})
			if err != nil || res.Text != "hello there" || res.Filtered || res.Language != "pt" {
				t.Fatalf("%s: %+v %v", declared, res, err)
			}
			if b.got.MIMEType != mt || b.got.Language != "pt" || !bytes.Equal(b.audio, audio) {
				t.Fatalf("%s: forwarded %q %q", declared, b.got.MIMEType, b.got.Language)
			}
		}
	}
	// audio/x-wav is forwarded as audio/wav; MPEG frame sync is accepted without ID3.
	b := &t09aiBackend{tr: Transcript{Text: "hi there"}}
	if _, err := t09aiService(b, nil).Transcribe(context.Background(), TranscribeInput{Audio: t09aiAudio["audio/wav"], MIMEType: "audio/x-wav"}); err != nil || b.got.MIMEType != "audio/wav" {
		t.Fatalf("x-wav: %v %q", err, b.got.MIMEType)
	}
	if _, err := t09aiService(b, nil).Transcribe(context.Background(), TranscribeInput{Audio: []byte{0xFF, 0xFB, 0x90, 0x00, 1, 2, 3, 4}, MIMEType: "audio/mpeg"}); err != nil {
		t.Fatalf("mpeg sync: %v", err)
	}
}

func TestTranscribeLanguageFallbackAndResult(t *testing.T) {
	b := &t09aiBackend{tr: Transcript{Text: "ciao a tutti", Language: "italian", Duration: 2.5}}
	svc := t09aiService(b, func(c *config.TranscribeCapability) { c.Language = "it" })
	res, err := svc.Transcribe(context.Background(), TranscribeInput{Audio: t09aiAudio["audio/ogg"], MIMEType: "audio/ogg"})
	if err != nil || b.got.Language != "it" || res.Language != "it" || res.Duration != 2.5 {
		t.Fatalf("%+v %v lang=%q", res, err, b.got.Language)
	}
	b = &t09aiBackend{tr: Transcript{Text: "hello everyone", Language: "english"}}
	res, _ = t09aiService(b, nil).Transcribe(context.Background(), TranscribeInput{Audio: t09aiAudio["audio/ogg"], MIMEType: "audio/ogg"})
	if b.got.Language != "" || res.Language != "en" {
		t.Fatalf("auto-detect: sent %q got %q", b.got.Language, res.Language)
	}
}

func TestTranscribeFiltersAndNormalises(t *testing.T) {
	var rules []string
	hook := WithFilteredHook(func(r string) { rules = append(rules, r) })
	run := func(tr Transcript) (TranscribeResult, error) {
		return t09aiService(&t09aiBackend{tr: tr}, nil, hook).Transcribe(context.Background(), TranscribeInput{Audio: t09aiAudio["audio/ogg"], MIMEType: "audio/ogg"})
	}
	for _, c := range []struct {
		name string
		tr   Transcript
		rule string
	}{
		{"phrase", Transcript{Text: " Thanks for watching! "}, FilterRulePhrase},
		{"segments", Transcript{Text: "some words", Segments: t09aiSeg(0.7, -0.5)}, FilterRuleSegments},
		{"empty", Transcript{Text: "   "}, FilterRuleEmpty},
		{"control only", Transcript{Text: "\u200b\u0007"}, FilterRuleEmpty},
	} {
		rules = nil
		res, err := run(c.tr)
		if err != nil || !res.Filtered || res.Text != "" || len(rules) != 1 || rules[0] != c.rule {
			t.Fatalf("%s: %+v %v rules=%v", c.name, res, err, rules)
		}
	}
	rules = nil
	res, err := run(Transcript{Text: "  Hello\u200b wor\x00ld\n"})
	if err != nil || res.Text != "Hello world" || res.Filtered || len(rules) != 0 {
		t.Fatalf("normalised: %+v %v", res, err)
	}
	long := strings.Repeat("parola uno due tre quattro ", 100)
	res, err = run(Transcript{Text: long})
	if err != nil || len([]rune(res.Text)) > protocol.SpeechTextMaxLen || res.Text == "" {
		t.Fatalf("long text: %d %v", len([]rune(res.Text)), err)
	}
}

func TestTranscribeUpstreamErrors(t *testing.T) {
	b := &t09aiBackend{err: &UpstreamError{Status: 500, Code: protocol.CodeAIUpstreamUnavailable}}
	_, err := t09aiService(b, nil).Transcribe(context.Background(), TranscribeInput{Audio: t09aiAudio["audio/ogg"], MIMEType: "audio/ogg"})
	var ue *UpstreamError
	if !errors.As(err, &ue) {
		t.Fatalf("err = %v", err)
	}
	// The context of the caller ends the call.
	ctx, cancel := context.WithCancel(context.Background())
	b = &t09aiBackend{block: true}
	go func() { time.Sleep(20 * time.Millisecond); cancel() }()
	_, err = t09aiService(b, nil).Transcribe(ctx, TranscribeInput{Audio: t09aiAudio["audio/ogg"], MIMEType: "audio/ogg"})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel: %v", err)
	}
	// The configured timeout ends it with a stable code.
	b = &t09aiBackend{block: true}
	svc := t09aiService(b, func(c *config.TranscribeCapability) { c.TimeoutSeconds = 1 })
	start := time.Now()
	_, err = svc.Transcribe(context.Background(), TranscribeInput{Audio: t09aiAudio["audio/ogg"], MIMEType: "audio/ogg"})
	if protocol.CodeOf(err) != protocol.CodeAIUpstreamTimeout && !errors.As(err, &ue) || time.Since(start) > 3*time.Second {
		t.Fatalf("timeout: %v after %v", err, time.Since(start))
	}
	if ue == nil || ue.Code != protocol.CodeAIUpstreamTimeout {
		t.Fatalf("timeout code: %v", err)
	}
}

func TestTranscribeRateLimiter(t *testing.T) {
	rl := NewRateLimiter(t06aiSettings(func(s *RateSettings) { s.TranscribePerMinute = 2 }), WithRateClock(t06aiNewClock()))
	b := &t09aiBackend{tr: Transcript{Text: "hello there"}}
	svc := t09aiService(b, nil, WithTranscribeLimiter(rl))
	in := TranscribeInput{Audio: t09aiAudio["audio/ogg"], MIMEType: "audio/ogg", Meta: RequestMeta{RoomID: "r", PeerID: "p"}}
	for i := 0; i < 2; i++ {
		if _, err := svc.Transcribe(context.Background(), in); err != nil {
			t.Fatal(err)
		}
	}
	_, err := svc.Transcribe(context.Background(), in)
	var rr *RateRefusal
	if !errors.As(err, &rr) || rr.Decision.Code != protocol.CodeRateLimited || b.calls != 2 {
		t.Fatalf("err = %v calls=%d", err, b.calls)
	}
	// Bad audio does not spend the bucket; another peer has its own.
	in.Meta.PeerID = "q"
	if _, err := svc.Transcribe(context.Background(), in); err != nil {
		t.Fatal(err)
	}
}

func TestTranscribeEndToEndMultipart(t *testing.T) {
	t02aiNoLeak(t)
	srv := aitest.New(t, aitest.WithTranscript("good morning team"))
	g := NewGateway(t02aiRegistry(t, t02aiCfg(srv.URL)))
	svc := t09aiService(g, nil)
	res, err := svc.Transcribe(context.Background(), TranscribeInput{
		Base64: t09aiB64(t09aiAudio["audio/webm"]), MIMEType: "audio/webm;codecs=opus", Language: "en-GB", DurationMs: 3000,
	})
	if err != nil || res.Text != "good morning team" || res.Filtered {
		t.Fatalf("%+v %v", res, err)
	}
	mp := srv.Requests(aitest.Transcribe)[0].Multipart
	if mp.FileName != "segment.webm" || mp.FileContentType != "audio/webm" || mp.Fields["language"] != "en" ||
		mp.Fields["response_format"] != "verbose_json" {
		t.Fatalf("multipart = %+v", mp)
	}
	// A phantom upstream answer is a success with filtered:true.
	srv2 := aitest.New(t, aitest.WithTranscript("Thanks for watching!"))
	g2 := NewGateway(t02aiRegistry(t, t02aiCfg(srv2.URL)))
	res, err = t09aiService(g2, nil).Transcribe(context.Background(), TranscribeInput{Audio: t09aiAudio["audio/webm"], MIMEType: "audio/webm"})
	if err != nil || !res.Filtered || res.Text != "" {
		t.Fatalf("%+v %v", res, err)
	}
	// Non-JSON upstream answer: stable code.
	srv3 := aitest.New(t)
	srv3.Script(aitest.Transcribe, aitest.MalformedJSON())
	g3 := NewGateway(t02aiRegistry(t, t02aiCfg(srv3.URL)))
	_, err = t09aiService(g3, nil).Transcribe(context.Background(), TranscribeInput{Audio: t09aiAudio["audio/webm"], MIMEType: "audio/webm"})
	if protocol.CodeOf(err) != protocol.CodeAIUpstreamBadResponse && MapError(err).Code != protocol.CodeAIUpstreamBadResponse {
		t.Fatalf("err = %v", err)
	}
}

func TestTranscribeNeverLogsContent(t *testing.T) {
	logger, logs := t02aiLogger()
	srv := aitest.New(t, aitest.WithTranscript("t09-transcript-canary-salary-figures"))
	reg := NewRegistry(WithLogger(logger), WithRetryClock(newT02aiClock(), func() float64 { return 0 }))
	if err := reg.Reload(t02aiCfg(srv.URL)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(reg.Close)
	audio := append(append([]byte{}, t09aiAudio["audio/ogg"]...), []byte("t09-audio-canary")...)
	res, err := t09aiService(NewGateway(reg), nil).Transcribe(context.Background(), TranscribeInput{Base64: t09aiB64(audio), MIMEType: "audio/ogg"})
	if err != nil || res.Text == "" {
		t.Fatalf("%+v %v", res, err)
	}
	out := logs.String()
	for _, bad := range []string{"t09-transcript-canary", "t09-audio-canary", t09aiB64([]byte("t09-audio-canary")), "salary"} {
		if strings.Contains(out, bad) {
			t.Fatalf("log carries %q: %s", bad, out)
		}
	}
}

func TestSniffAudioAndWAVDuration(t *testing.T) {
	for mt, a := range t09aiAudio {
		if got := sniffAudio(a); got != mt {
			t.Errorf("sniff(%s) = %q", mt, got)
		}
	}
	for _, b := range [][]byte{nil, {0x1A, 0x45}, []byte("RIFF\x00\x00\x00\x00AVI "), {0xFF, 0xE1, 0, 0}, []byte("<html>")} {
		if got := sniffAudio(b); got != "" {
			t.Errorf("sniff(%q) = %q", b, got)
		}
	}
	if d, ok := wavDuration(t09aiWAV(5)); !ok || d != 5*time.Second {
		t.Errorf("wav duration = %v %v", d, ok)
	}
	if _, ok := wavDuration(t09aiWAV(1)[:20]); ok {
		t.Error("truncated header accepted")
	}
}

func TestHallucinationSpeakablePhrasesSurviveConfidence(t *testing.T) {
	h := NewHallucination(t09aiFilterCfg())
	for _, p := range append(append([]string{}, weakPhrases...), "see you next time", "alla prossima", "Продолжение следует", "To be continued") {
		if drop, _ := h.Check(p, t09aiSeg(0.05, -0.2)); drop {
			t.Errorf("confident %q was dropped", p)
		}
	}
	for _, p := range strongPhrases {
		for _, w := range weakPhrases {
			if filterKey(p) == filterKey(w) {
				t.Errorf("%q is in both tables", p)
			}
		}
	}
}

func TestStrictBase64(t *testing.T) {
	ok := t09aiB64(t09aiAudio["audio/ogg"])
	for name, in := range map[string]string{
		"newline": ok[:8] + "\n" + ok[8:], "crlf": ok[:8] + "\r\n" + ok[8:], "space": ok[:8] + " " + ok[8:],
		"urlsafe":     strings.NewReplacer("+", "-", "/", "_").Replace(base64.StdEncoding.EncodeToString([]byte{0xfb, 0xff, 0xfe, 0xfb, 0xff, 0xfe})),
		"padding mid": "AA==AAAA", "unpadded": strings.TrimRight(t09aiB64([]byte{1, 2}), "="),
	} {
		_, err := t09aiService(&t09aiBackend{}, nil).Transcribe(context.Background(), TranscribeInput{Base64: in, MIMEType: "audio/ogg"})
		if protocol.CodeOf(err) != protocol.CodeTranscribeBadAudio {
			t.Errorf("%s: %v", name, err)
		}
	}
	if !strictBase64(ok) {
		t.Fatal("valid base64 refused")
	}
}

func TestSniffStricter(t *testing.T) {
	pad := make([]byte, 32)
	for _, brand := range []string{"heic", "avif", "qt  ", "mif1"} {
		if got := sniffAudio(append(append([]byte{0, 0, 0, 0x18, 'f', 't', 'y', 'p'}, brand...), pad...)); got != "" {
			t.Errorf("ftyp %q sniffed as %q", brand, got)
		}
	}
	for _, brand := range []string{"M4A ", "isom", "mp42", "dash", "3gp4", "3gp7", "3g2b", "3g2c"} {
		if got := sniffAudio(append(append([]byte{0, 0, 0, 0x18, 'f', 't', 'y', 'p'}, brand...), pad...)); got != "audio/mp4" {
			t.Errorf("ftyp %q sniffed as %q", brand, got)
		}
	}
	for _, h := range [][]byte{{0xFF, 0xFB, 0xF0, 0}, {0xFF, 0xFB, 0x00, 0}, {0xFF, 0xFB, 0x9C, 0}, {0xFF, 0xF9, 0x90, 0}, {0xFF, 0xE9, 0x90, 0}} {
		if got := sniffAudio(append(h, pad...)); got != "" {
			t.Errorf("header %x sniffed as %q", h, got)
		}
	}
	// A valid first frame (MPEG1 L3, 128 kbit/s, 44.1 kHz = 417 bytes) needs a second sync there.
	frame := append([]byte{0xFF, 0xFB, 0x90, 0x00}, make([]byte, 413)...)
	if sniffAudio(append(append([]byte{}, frame...), 0xFF, 0xFB, 0x90, 0x00)) != "audio/mpeg" {
		t.Error("two frames refused")
	}
	if sniffAudio(append(append([]byte{}, frame...), 1, 2, 3, 4, 5)) != "" {
		t.Error("missing second sync accepted")
	}
	// Random data that starts with a sync-like prefix is almost never audio.
	r := rand.New(rand.NewSource(1))
	accepted := 0
	for i := 0; i < 2000; i++ {
		b := make([]byte, 2048)
		_, _ = r.Read(b)
		b[0], b[1] = 0xFF, 0xF0|b[1]&0x0F
		if sniffAudio(b) == "audio/mpeg" {
			accepted++
		}
	}
	if accepted > 20 {
		t.Errorf("%d of 2000 random buffers accepted", accepted)
	}
}

func TestTranscribeWAVHeaderCannotHideLength(t *testing.T) {
	w := t09aiWAV(1) // declares 1 s
	w = append(w, make([]byte, 16000*2*40)...)
	_, err := t09aiService(&t09aiBackend{}, func(c *config.TranscribeCapability) { c.MaxAudioBytes = 4 << 20 }).Transcribe(context.Background(), TranscribeInput{Audio: w, MIMEType: "audio/wav"})
	if protocol.CodeOf(err) != protocol.CodeTranscribeBadAudio {
		t.Fatalf("err = %v", err)
	}
	w = t09aiWAV(1)
	binary.LittleEndian.PutUint32(w[40:], 0xFFFFFFFF) // streaming placeholder
	w = append(w, make([]byte, 16000*2*40)...)
	if d, ok := wavDuration(w); !ok || d < 30*time.Second {
		t.Fatalf("placeholder size: %v %v", d, ok)
	}
}

func TestTranscribeBytesPerDeclaredSecond(t *testing.T) {
	bigCfg := func(c *config.TranscribeCapability) { c.MaxAudioBytes = 16 << 20 }
	run := func(a []byte, mime string, ms int) error {
		_, err := t09aiService(&t09aiBackend{tr: Transcript{Text: "hello there"}}, bigCfg).Transcribe(context.Background(), TranscribeInput{Audio: a, MIMEType: mime, DurationMs: ms})
		return err
	}
	// ALAC in mp4 at about 172 KiB/s, 3 s declared: accepted.
	alac := append([]byte{0, 0, 0, 0x18, 'f', 't', 'y', 'p', 'M', '4', 'A', ' '}, make([]byte, 172<<10*3)...)
	if err := run(alac, "audio/mp4", 3000); err != nil {
		t.Fatalf("alac: %v", err)
	}
	// 40 s of data declared as 1 s: refused.
	fake := append([]byte("OggS"), make([]byte, 40*192<<10)...)
	if protocol.CodeOf(run(fake, "audio/ogg", 1000)) != protocol.CodeTranscribeBadAudio {
		t.Fatal("40 s as 1 s accepted")
	}
	// A large ID3v2 tag (cover art) does not count.
	tag := 2 << 20
	mp3 := append([]byte{'I', 'D', '3', 4, 0, 0, byte(tag >> 21 & 0x7f), byte(tag >> 14 & 0x7f), byte(tag >> 7 & 0x7f), byte(tag & 0x7f)}, make([]byte, tag+1000)...)
	if err := run(mp3, "audio/mpeg", 1000); err != nil {
		t.Fatalf("id3 tag: %v", err)
	}
	if id3v2Size([]byte{'I', 'D', '3', 4, 0, 0, 0x7f, 0x7f, 0x7f, 0x7f, 1}) != 0 || id3v2Size([]byte{'I', 'D', '3', 4, 0, 0, 0, 0, 0x80, 0}) != 0 {
		t.Fatal("out-of-range or non-synchsafe tag size trusted")
	}
}

func TestTranscribeInputRedacted(t *testing.T) {
	in := TranscribeInput{Base64: "t09-secret-audio-AAAA", Audio: []byte("t09-secret-bytes"), MIMEType: "audio/ogg", DurationMs: 5}
	logger, logs := t02aiLogger()
	logger.Info("x", "in", in, "ptr", &in)
	out := fmt.Sprintf("%s|%v|%+v|%#v|%s", in, in, in, in, logs.String())
	if strings.Contains(out, "t09-secret") || strings.Contains(out, "116, 48, 57") || !strings.Contains(out, "audio/ogg") {
		t.Fatalf("leak: %s", out)
	}
}

type t09aiKeeper struct {
	t09aiBackend
	mu   sync.Mutex
	kept []byte
	gate chan struct{}
}

func (k *t09aiKeeper) Transcribe(ctx context.Context, p string, req TranscribeRequest) (Transcript, error) {
	if r, ok := req.Audio.(*audioReader); ok {
		k.mu.Lock()
		k.kept = r.b
		k.mu.Unlock()
	}
	if k.gate != nil {
		<-k.gate
	}
	return k.tr, nil
}

func TestTranscribeDecodedBufferCleared(t *testing.T) {
	k := &t09aiKeeper{t09aiBackend: t09aiBackend{tr: Transcript{Text: "hello there"}}}
	_, err := t09aiService(k, nil).Transcribe(context.Background(), TranscribeInput{Base64: t09aiB64(t09aiAudio["audio/ogg"]), MIMEType: "audio/ogg"})
	if err != nil || len(k.kept) == 0 {
		t.Fatalf("%v kept=%d", err, len(k.kept))
	}
	if !bytes.Equal(k.kept, make([]byte, len(k.kept))) {
		t.Fatal("decoded audio not cleared")
	}
}

func TestTranscribeConcurrencyCap(t *testing.T) {
	k := &t09aiKeeper{t09aiBackend: t09aiBackend{tr: Transcript{Text: "hello there"}}, gate: make(chan struct{})}
	svc := t09aiService(k, nil, WithTranscribeConcurrency(2))
	in := TranscribeInput{Audio: t09aiAudio["audio/ogg"], MIMEType: "audio/ogg"}
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); _, _ = svc.Transcribe(context.Background(), in) }()
	}
	deadline := time.Now().Add(2 * time.Second)
	for len(svc.sem) < 2 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	start := time.Now()
	_, err := svc.Transcribe(context.Background(), in)
	if protocol.CodeOf(err) != protocol.CodeServerBusy || time.Since(start) > time.Second {
		t.Fatalf("err = %v", err)
	}
	close(k.gate)
	wg.Wait()
	if _, err := svc.Transcribe(context.Background(), in); err != nil {
		t.Fatalf("after release: %v", err)
	}
}

// Two services that share their slots (the REST and the WebSocket path of the server) hold one cap together.
func TestTranscribeSlotsAreSharedBetweenServices(t *testing.T) {
	k := &t09aiKeeper{t09aiBackend: t09aiBackend{tr: Transcript{Text: "hello there"}}, gate: make(chan struct{})}
	ws := t09aiService(k, nil, WithTranscribeConcurrency(2))
	rest := t09aiService(k, nil, WithTranscribeSlotsOf(ws))
	in := TranscribeInput{Audio: t09aiAudio["audio/ogg"], MIMEType: "audio/ogg"}
	var wg sync.WaitGroup
	for _, svc := range []*TranscribeService{ws, rest} { // one in flight on each service
		wg.Add(1)
		go func() { defer wg.Done(); _, _ = svc.Transcribe(context.Background(), in) }()
	}
	deadline := time.Now().Add(5 * time.Second)
	for len(ws.sem) < 2 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	for name, svc := range map[string]*TranscribeService{"ws": ws, "rest": rest} {
		done := make(chan error, 1)
		go func() { _, err := svc.Transcribe(context.Background(), in); done <- err }()
		select {
		case err := <-done:
			if protocol.CodeOf(err) != protocol.CodeServerBusy {
				t.Errorf("%s: err = %v, want server.busy: the two services share two slots", name, err)
			}
		case <-time.After(10 * time.Second): // it got a slot and waits at the gate: the slots are not shared
			t.Errorf("%s: not refused: the two services do not share their slots", name)
		}
	}
	close(k.gate)
	wg.Wait()
	if _, err := rest.Transcribe(context.Background(), in); err != nil {
		t.Fatalf("after release: %v", err)
	}
}
