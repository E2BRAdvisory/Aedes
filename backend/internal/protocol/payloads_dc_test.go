package protocol

import (
	"fmt"
	"testing"
)

func TestPayloadsDCChat(t *testing.T) {
	m := t03ID(1)
	msg := func(rest string) string { return `{"t":"chat.msg","msgId":"` + m + `",` + rest + `}` }
	t03Run(t, []t03Case{
		{name: "text", js: msg(`"text":"hello","kind":"text","private":false,"sentAt":1700000000000`)},
		{name: "private reply", js: msg(`"text":"hi","kind":"text","private":true,"replyTo":"` + t03ID(2) + `","sentAt":1`)},
		{name: "gif", js: msg(`"text":"gif","kind":"gif","private":false,"gifUrl":"https://media.example.com/a.gif","sentAt":1`)},
		{name: "file_ref", js: msg(`"text":"a.pdf","kind":"file_ref","private":false,"sentAt":1`)},
		{name: "ai", js: msg(`"text":"answer","kind":"ai","private":false,"sentAt":1`)},
		{name: "4000 code points", js: msg(`"text":"` + t03Repeat("a", 4000) + `","kind":"text","private":false,"sentAt":1`)},
		{name: "4001 code points", js: msg(`"text":"` + t03Repeat("a", 4001) + `","kind":"text","private":false,"sentAt":1`), code: CodeProtocolInvalidPayload, field: "/payload/text"},
		{name: "empty text", js: msg(`"text":"","kind":"text","private":false,"sentAt":1`), code: CodeProtocolInvalidPayload, field: "/payload/text"},
		{name: "multi-line", js: msg(`"text":"a\nb","kind":"text","private":false,"sentAt":1`)},
		{name: "unknown kind", js: msg(`"text":"a","kind":"video","private":false,"sentAt":1`), code: CodeProtocolInvalidPayload, field: "/payload/kind"},
		{name: "wrong t", js: `{"t":"chat.edit","msgId":"` + m + `","text":"a","kind":"text","sentAt":1}`, code: CodeProtocolInvalidPayload, field: "/payload/t"},
		{name: "missing t", js: `{"msgId":"` + m + `","text":"a","kind":"text","sentAt":1}`, code: CodeProtocolInvalidPayload, field: "/payload/t"},
		{name: "bad msgId", js: `{"t":"chat.msg","msgId":"1","text":"a","kind":"text","sentAt":1}`, code: CodeProtocolInvalidPayload, field: "/payload/msgId"},
		{name: "bad replyTo", js: msg(`"text":"a","kind":"text","private":false,"replyTo":"x","sentAt":1`), code: CodeProtocolInvalidPayload, field: "/payload/replyTo"},
		{name: "gifUrl on a text message", js: msg(`"text":"a","kind":"text","private":false,"gifUrl":"https://media.example.com/a.gif","sentAt":1`), code: CodeProtocolInvalidPayload, field: "/payload/gifUrl"},
		{name: "gifUrl http", js: msg(`"text":"a","kind":"gif","private":false,"gifUrl":"http://media.example.com/a.gif","sentAt":1`), code: CodeProtocolInvalidPayload, field: "/payload/gifUrl"},
		{name: "gifUrl private ip", js: msg(`"text":"a","kind":"gif","private":false,"gifUrl":"https://10.0.0.1/a.gif","sentAt":1`), code: CodeProtocolInvalidPayload, field: "/payload/gifUrl"},
		{name: "gifUrl data url", js: msg(`"text":"a","kind":"gif","private":false,"gifUrl":"` + t03GIFURL + `","sentAt":1`), code: CodeProtocolInvalidPayload, field: "/payload/gifUrl"},
		{name: "negative sentAt", js: msg(`"text":"a","kind":"text","private":false,"sentAt":-1`), code: CodeProtocolInvalidPayload, field: "/payload/sentAt"},
	}, (*DCChatMsg).Validate)

	t.Run("chat.reaction", func(t *testing.T) {
		r := func(rest string) string { return `{"t":"chat.reaction","msgId":"` + m + `",` + rest + `}` }
		t03Run(t, []t03Case{
			{name: "add", js: r(`"emoji":"🎉","op":"add"`)},
			{name: "remove", js: r(`"emoji":"👍🏽","op":"remove"`)},
			{name: "16 code points", js: r(`"emoji":"` + t03Repeat("😀", 16) + `","op":"add"`)},
			{name: "17 code points", js: r(`"emoji":"` + t03Repeat("😀", 17) + `","op":"add"`), code: CodeProtocolInvalidPayload, field: "/payload/emoji"},
			{name: "empty", js: r(`"emoji":"","op":"add"`), code: CodeProtocolInvalidPayload, field: "/payload/emoji"},
			{name: "bad op", js: r(`"emoji":"🎉","op":"toggle"`), code: CodeProtocolInvalidPayload, field: "/payload/op"},
			{name: "bad msgId", js: `{"t":"chat.reaction","msgId":"x","emoji":"🎉","op":"add"}`, code: CodeProtocolInvalidPayload, field: "/payload/msgId"},
		}, (*DCChatReaction).Validate)
	})
	t.Run("chat.edit", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "valid", js: `{"t":"chat.edit","msgId":"` + m + `","text":"fixed"}`},
			{name: "4001", js: `{"t":"chat.edit","msgId":"` + m + `","text":"` + t03Repeat("a", 4001) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/text"},
			{name: "empty", js: `{"t":"chat.edit","msgId":"` + m + `","text":""}`, code: CodeProtocolInvalidPayload, field: "/payload/text"},
			{name: "bad msgId", js: `{"t":"chat.edit","msgId":"","text":"a"}`, code: CodeProtocolInvalidPayload, field: "/payload/msgId"},
		}, (*DCChatEdit).Validate)
	})
	t.Run("chat.delete", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "valid", js: `{"t":"chat.delete","msgId":"` + m + `"}`},
			{name: "bad msgId", js: `{"t":"chat.delete","msgId":"zz"}`, code: CodeProtocolInvalidPayload, field: "/payload/msgId"},
		}, (*DCChatDelete).Validate)
	})
}

func TestPayloadsDCSpeechMicEditor(t *testing.T) {
	t.Run("speech", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "valid", js: `{"t":"speech","text":"hello","final":true,"lang":"it-IT","at":1700000000000}`},
			{name: "1000", js: `{"t":"speech","text":"` + t03Repeat("a", 1000) + `","final":false,"at":1}`},
			{name: "1001", js: `{"t":"speech","text":"` + t03Repeat("a", 1001) + `","final":false,"at":1}`, code: CodeProtocolInvalidPayload, field: "/payload/text"},
			{name: "empty", js: `{"t":"speech","text":"","final":false,"at":1}`, code: CodeProtocolInvalidPayload, field: "/payload/text"},
			{name: "bad lang", js: `{"t":"speech","text":"a","final":false,"lang":"it_IT","at":1}`, code: CodeProtocolInvalidPayload, field: "/payload/lang"},
			{name: "negative at", js: `{"t":"speech","text":"a","final":false,"at":-1}`, code: CodeProtocolInvalidPayload, field: "/payload/at"},
		}, (*DCSpeech).Validate)
	})
	t.Run("mic.volume", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "0", js: `{"t":"mic.volume","v":0}`},
			{name: "100", js: `{"t":"mic.volume","v":100}`},
			{name: "101", js: `{"t":"mic.volume","v":101}`, code: CodeProtocolInvalidPayload, field: "/payload/v"},
			{name: "-1", js: `{"t":"mic.volume","v":-1}`, code: CodeProtocolInvalidPayload, field: "/payload/v"},
		}, (*DCMicVolume).Validate)
	})
	t.Run("editor", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "open", js: `{"t":"editor.open"}`},
			{name: "open with the wrong t", js: `{"t":"editor.lock"}`, code: CodeProtocolInvalidPayload, field: "/payload/t"},
		}, (*DCEditorOpen).Validate)
		t03Run(t, []t03Case{
			{name: "lock", js: `{"t":"editor.lock","locked":true}`},
			{name: "lock with the wrong t", js: `{"t":"editor.open","locked":true}`, code: CodeProtocolInvalidPayload, field: "/payload/t"},
		}, (*DCEditorLock).Validate)
	})
}

func TestPayloadsDCFile(t *testing.T) {
	id := t03TransferID(42)
	offer := func(rest string) string { return `{"t":"file.offer","transferId":"` + id + `",` + rest + `}` }
	t03Run(t, []t03Case{
		{name: "valid", js: offer(`"name":"a.txt","size":100,"mime":"text/plain","chunkBytes":65512,"sha256":true,"private":false`)},
		{name: "min chunk", js: offer(`"name":"a.txt","size":100,"mime":"","chunkBytes":16360,"sha256":false,"private":true`)},
		{name: "chunk under", js: offer(`"name":"a.txt","size":100,"mime":"","chunkBytes":16359,"sha256":false,"private":true`), code: CodeProtocolInvalidPayload, field: "/payload/chunkBytes"},
		{name: "chunk over", js: offer(`"name":"a.txt","size":100,"mime":"","chunkBytes":65513,"sha256":false,"private":true`), code: CodeProtocolInvalidPayload, field: "/payload/chunkBytes"},
		{name: "bad name", js: offer(`"name":"a/b","size":100,"mime":"","chunkBytes":65512,"sha256":false,"private":true`), code: CodeFileInvalidName, field: "/payload/name"},
		{name: "size over", js: offer(fmt.Sprintf(`"name":"a","size":%d,"mime":"","chunkBytes":65512,"sha256":false,"private":true`, FileMaxBytesDefault+1)), code: CodeFileTooLarge, field: "/payload/size"},
		{name: "bad transfer id", js: `{"t":"file.offer","transferId":"x","name":"a","size":1,"mime":"","chunkBytes":65512}`, code: CodeProtocolInvalidPayload, field: "/payload/transferId"},
	}, (*DCFileOffer).Validate)

	t.Run("accept", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "default", js: `{"t":"file.accept","transferId":"` + id + `"}`},
			{name: "resume", js: `{"t":"file.accept","transferId":"` + id + `","resumeFrom":4194304}`},
			{name: "negative resume", js: `{"t":"file.accept","transferId":"` + id + `","resumeFrom":-1}`, code: CodeProtocolInvalidPayload, field: "/payload/resumeFrom"},
		}, (*DCFileAccept).Validate)
	})
	t.Run("reject", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "declined", js: `{"t":"file.reject","transferId":"` + id + `","reason":"declined"}`},
			{name: "too_large", js: `{"t":"file.reject","transferId":"` + id + `","reason":"too_large"}`},
			{name: "busy", js: `{"t":"file.reject","transferId":"` + id + `","reason":"busy"}`},
			{name: "other", js: `{"t":"file.reject","transferId":"` + id + `","reason":"no"}`, code: CodeProtocolInvalidPayload, field: "/payload/reason"},
		}, (*DCFileReject).Validate)
	})
	t.Run("progress", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "valid", js: `{"t":"file.progress","transferId":"` + id + `","receivedBytes":4194304}`},
			{name: "negative", js: `{"t":"file.progress","transferId":"` + id + `","receivedBytes":-1}`, code: CodeProtocolInvalidPayload, field: "/payload/receivedBytes"},
		}, (*DCFileProgress).Validate)
	})
	t.Run("done", func(t *testing.T) {
		digest := t03Repeat("ab", 32)
		t03Run(t, []t03Case{
			{name: "valid", js: `{"t":"file.done","transferId":"` + id + `","totalBytes":100,"chunks":2}`},
			{name: "with digest", js: `{"t":"file.done","transferId":"` + id + `","totalBytes":100,"chunks":2,"sha256":"` + digest + `"}`},
			{name: "short digest", js: `{"t":"file.done","transferId":"` + id + `","totalBytes":100,"chunks":2,"sha256":"abcd"}`, code: CodeProtocolInvalidPayload, field: "/payload/sha256"},
			{name: "uppercase digest", js: `{"t":"file.done","transferId":"` + id + `","totalBytes":100,"chunks":2,"sha256":"` + t03Repeat("AB", 32) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/sha256"},
			{name: "zero bytes", js: `{"t":"file.done","transferId":"` + id + `","totalBytes":0,"chunks":1}`, code: CodeProtocolInvalidPayload, field: "/payload/totalBytes"},
			{name: "zero chunks", js: `{"t":"file.done","transferId":"` + id + `","totalBytes":1,"chunks":0}`, code: CodeProtocolInvalidPayload, field: "/payload/chunks"},
			{name: "chunks over u32", js: `{"t":"file.done","transferId":"` + id + `","totalBytes":1,"chunks":4294967297}`, code: CodeProtocolInvalidPayload, field: "/payload/chunks"},
		}, (*DCFileDone).Validate)
	})
	t.Run("ack", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "ok", js: `{"t":"file.ack","transferId":"` + id + `","ok":true,"sha256Match":true}`},
			{name: "failed", js: `{"t":"file.ack","transferId":"` + id + `","ok":false}`},
			{name: "bad transfer id", js: `{"t":"file.ack","transferId":"","ok":true}`, code: CodeProtocolInvalidPayload, field: "/payload/transferId"},
		}, (*DCFileAck).Validate)
	})
	t.Run("cancel", func(t *testing.T) {
		t03Run(t, []t03Case{
			{name: "sender", js: `{"t":"file.cancel","transferId":"` + id + `","by":"sender"}`},
			{name: "receiver with reason", js: `{"t":"file.cancel","transferId":"` + id + `","by":"receiver","reason":"stalled"}`},
			{name: "bad side", js: `{"t":"file.cancel","transferId":"` + id + `","by":"server"}`, code: CodeProtocolInvalidPayload, field: "/payload/by"},
			{name: "long reason", js: `{"t":"file.cancel","transferId":"` + id + `","by":"sender","reason":"` + t03Repeat("r", 65) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/reason"},
		}, (*DCFileCancel).Validate)
	})
}

func TestPayloadsDCFrag(t *testing.T) {
	f := t03ID(77)
	t03Run(t, []t03Case{
		{name: "first of two", js: `{"t":"frag","fid":"` + f + `","i":0,"n":2,"d":"{\"a\":"}`},
		{name: "last of 1024", js: `{"t":"frag","fid":"` + f + `","i":1023,"n":1024,"d":""}`},
		{name: "n over", js: `{"t":"frag","fid":"` + f + `","i":0,"n":1025,"d":"x"}`, code: CodeProtocolInvalidPayload, field: "/payload/n"},
		{name: "n zero", js: `{"t":"frag","fid":"` + f + `","i":0,"n":0,"d":"x"}`, code: CodeProtocolInvalidPayload, field: "/payload/n"},
		{name: "i equals n", js: `{"t":"frag","fid":"` + f + `","i":2,"n":2,"d":"x"}`, code: CodeProtocolInvalidPayload, field: "/payload/i"},
		{name: "i negative", js: `{"t":"frag","fid":"` + f + `","i":-1,"n":2,"d":"x"}`, code: CodeProtocolInvalidPayload, field: "/payload/i"},
		{name: "bad fid", js: `{"t":"frag","fid":"1","i":0,"n":2,"d":"x"}`, code: CodeProtocolInvalidPayload, field: "/payload/fid"},
		{name: "d at the frame limit", js: `{"t":"frag","fid":"` + f + `","i":0,"n":2,"d":"` + t03Repeat("a", DCMaxFrameBytes) + `"}`},
		{name: "d over the frame limit", js: `{"t":"frag","fid":"` + f + `","i":0,"n":2,"d":"` + t03Repeat("a", DCMaxFrameBytes+1) + `"}`, code: CodeProtocolInvalidPayload, field: "/payload/d"},
	}, (*DCFrag).Validate)
}

// TestPayloadsDCConstantsMatchSpec pins the framing constants to the literals of
// 02 sections 7.1, 7.2.3, 7.3 and 7.4, which the TypeScript implementation uses.
func TestPayloadsDCConstantsMatchSpec(t *testing.T) {
	for name, c := range map[string][2]int64{
		"DCChannelCollabID":          {DCChannelCollabID, 0},
		"DCChannelFileID":            {DCChannelFileID, 1},
		"DCFileFrameVersion":         {DCFileFrameVersion, 0x01},
		"DCFileFrameTypeData":        {DCFileFrameTypeData, 0x01},
		"DCFileFlagLast":             {DCFileFlagLast, 1},
		"DCFileFrameHeaderBytes":     {DCFileFrameHeaderBytes, 24},
		"DCFileTransferIDBytes":      {DCFileTransferIDBytes, 16},
		"DCFileDefaultFrameBytes":    {DCFileDefaultFrameBytes, 65536},
		"DCFileLegacyFrameBytes":     {DCFileLegacyFrameBytes, 16384},
		"DCFileBufferedLowThreshold": {DCFileBufferedLowThreshold, 1048576},
		"DCFileHighWaterBytes":       {DCFileHighWaterBytes, 8 * 1048576},
		"DCFileStallTimeoutSec":      {DCFileStallTimeoutSec, 30},
		"DCFileMaxOutgoingPerPeer":   {DCFileMaxOutgoingPerPeer, 4},
		"DCFileMaxIncomingPerPeer":   {DCFileMaxIncomingPerPeer, 8},
		"DCFileOfferTimeoutSec":      {DCFileOfferTimeoutSec, 120},
		"DCFileProgressEveryBytes":   {DCFileProgressEveryBytes, 4 * 1048576},
		"DCFilePartialDiscardSec":    {DCFilePartialDiscardSec, 600},
		"DCFileBlobCompactBytes":     {DCFileBlobCompactBytes, 16 * 1048576},
		"DCFragTimeoutSec":           {DCFragTimeoutSec, 30},
		"DCYjsMarker":                {DCYjsMarker, 0xA1},
		"DCYjsKindSync":              {DCYjsKindSync, 0},
		"DCYjsKindUpdate":            {DCYjsKindUpdate, 1},
		"DCYjsKindAwareness":         {DCYjsKindAwareness, 2},
		"DCYjsDocIDMinLen":           {DCYjsDocIDMinLen, 1},
		"DCYjsDocIDMaxLen":           {DCYjsDocIDMaxLen, 32},
		"DCYjsMaxUpdateBytes":        {DCYjsMaxUpdateBytes, 4 * 1048576},
	} {
		if c[0] != c[1] {
			t.Errorf("%s = %d, spec says %d", name, c[0], c[1])
		}
	}
	if DCChannelCollabLabel != "reliable-collab" || DCChannelCollabProtocol != "aedes.collab.v1" ||
		DCChannelFileLabel != "file-transfer" || DCChannelFileProtocol != "aedes.file.v1" {
		t.Error("channel labels or protocols drifted from 02 section 7.1")
	}
	// The default chunk payload is 65 512 bytes (7.4.2).
	if DCMaxChunkBytes != 65512 || DCMinChunkBytes != 16360 {
		t.Errorf("chunk bounds %d..%d", DCMinChunkBytes, DCMaxChunkBytes)
	}
}
