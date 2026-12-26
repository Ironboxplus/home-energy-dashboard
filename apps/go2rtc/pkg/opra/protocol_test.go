package opra

import (
	"math"
	"testing"
)

func TestTrailingJSONIsRejected(t *testing.T) {
	if _, err := ParseControl([]byte(`{"v":2,"type":"PING"}{"v":2,"type":"PONG"}`)); err == nil {
		t.Fatal("accepted a second trailing JSON value")
	}
}

func TestHelloCarriesEntriesNeverSourceOrPath(t *testing.T) {
	hello := Control{V: Version, Type: Hello, Entries: []Entry{
		{Key: "rec:2026-09-26T01:02:03.594Z", Kind: KindMedia, StartMs: 1_790_000_000_000, DurationMs: 18_000},
		{Key: "thumb:2026-09-26T01:00:00.000Z", Kind: KindImage},
	}}
	encoded, err := hello.Encode()
	if err != nil {
		t.Fatal(err)
	}
	raw := string(encoded)
	for _, forbidden := range []string{"source", "path", "\\"} {
		if contains(raw, forbidden) {
			t.Fatalf("HELLO leaked %q: %s", forbidden, raw)
		}
	}
	decoded, err := ParseControl(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if len(decoded.Entries) != 2 || decoded.Entries[0].Key != "rec:2026-09-26T01:02:03.594Z" {
		t.Fatalf("HELLO entries did not round trip: %#v", decoded.Entries)
	}
}

func TestPlayValidation(t *testing.T) {
	ok := `{"v":2,"type":"PLAY","streamId":3,"items":[{"key":"rec:a"}],"startMs":1500,"variant":"copy","speed":1,"follow":true}`
	decoded, err := ParseControl([]byte(ok))
	if err != nil || decoded.StreamID != 3 || len(decoded.Items) != 1 || !decoded.Follow || decoded.StartMs != 1500 {
		t.Fatalf("valid PLAY rejected: %v %#v", err, decoded)
	}
	for name, bad := range map[string]string{
		"no stream id":    `{"v":2,"type":"PLAY","items":[{"key":"rec:a"}],"variant":"copy","speed":1}`,
		"no items":        `{"v":2,"type":"PLAY","streamId":3,"variant":"copy","speed":1}`,
		"two items":       `{"v":2,"type":"PLAY","streamId":3,"items":[{"key":"rec:a"},{"key":"rec:b"}],"variant":"copy","speed":1}`,
		"negative start":  `{"v":2,"type":"PLAY","streamId":3,"items":[{"key":"rec:a"}],"startMs":-1,"variant":"copy","speed":1}`,
		"unknown variant": `{"v":2,"type":"PLAY","streamId":3,"items":[{"key":"rec:a"}],"variant":"vp9","speed":1}`,
		"speed 2":         `{"v":2,"type":"PLAY","streamId":3,"items":[{"key":"rec:a"}],"variant":"h264","speed":2}`,
		"copy at 4x":      `{"v":2,"type":"PLAY","streamId":3,"items":[{"key":"rec:a"}],"variant":"copy","speed":4}`,
		"copy at 100x":    `{"v":2,"type":"PLAY","streamId":3,"items":[{"key":"rec:a"}],"variant":"copy","speed":100}`,
		"empty key":       `{"v":2,"type":"PLAY","streamId":3,"items":[{"key":""}],"variant":"copy","speed":1}`,
	} {
		if _, err := ParseControl([]byte(bad)); err == nil {
			t.Fatalf("accepted PLAY with %s", name)
		}
	}
	if _, err := ParseControl([]byte(`{"v":2,"type":"PLAY","streamId":3,"items":[{"key":"rec:a"}],"variant":"h264","speed":10}`)); err != nil {
		t.Fatalf("h264 10x rejected: %v", err)
	}
	if _, err := ParseControl([]byte(`{"v":2,"type":"PLAY","streamId":3,"items":[{"key":"rec:a"}],"variant":"h264","speed":100}`)); err != nil {
		t.Fatalf("h264 100x rejected: %v", err)
	}
}

func TestCreditAndStopNeedAStream(t *testing.T) {
	for _, bad := range []string{`{"v":2,"type":"CREDIT","untilMs":10000}`, `{"v":2,"type":"STOP"}`} {
		if _, err := ParseControl([]byte(bad)); err == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
	if c, err := ParseControl([]byte(`{"v":2,"type":"CREDIT","streamId":3,"untilMs":40000}`)); err != nil || c.UntilMs != 40000 {
		t.Fatalf("valid CREDIT: %v %#v", err, c)
	}
}

func TestImageRequestValidationAndWidthClamp(t *testing.T) {
	if _, err := ParseControl([]byte(`{"v":2,"type":"IMAGE","requestId":1,"key":"thumb:x"}`)); err == nil {
		t.Fatal("accepted IMAGE with no width")
	}
	decoded, err := ParseControl([]byte(`{"v":2,"type":"IMAGE","requestId":1,"key":"thumb:x","width":240}`))
	if err != nil || decoded.Width != 240 {
		t.Fatalf("valid IMAGE rejected: %v %#v", err, decoded)
	}
	if ClampImageWidth(1) != MinImageWidth || ClampImageWidth(99999) != MaxImageWidth || ClampImageWidth(240) != 240 {
		t.Fatalf("ClampImageWidth bounds wrong: %d %d %d", ClampImageWidth(1), ClampImageWidth(99999), ClampImageWidth(240))
	}
}

func TestFrameBigEndianAndStrictBounds(t *testing.T) {
	header := Header{Version: Version, Type: Stream, Flags: FlagFirst | FlagLast, RequestID: 0x01020304, AbsoluteOffset: uint64(math.MaxUint32) + 9, TotalLength: 3, ChunkOffset: 0}
	encoded, err := EncodeFrame(header, []byte{1, 2, 3})
	if err != nil {
		t.Fatal(err)
	}
	decoded, payload, err := DecodeFrame(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if decoded.AbsoluteOffset != header.AbsoluteOffset || decoded.RequestID != header.RequestID || string(payload) != "\x01\x02\x03" {
		t.Fatalf("bad big endian round trip: %#v %#v", decoded, payload)
	}
	encoded[32] = 4
	if _, _, err = DecodeFrame(encoded); err == nil {
		t.Fatal("accepted payload length mismatch")
	}
}

func TestFrameRejectsV1Peer(t *testing.T) {
	header := Header{Version: 1, Type: Data, TotalLength: 1}
	if err := header.Validate(); err == nil {
		t.Fatal("accepted a v1 frame header")
	}
}

// Regression test for M9: MaxRead must allow single fragments up to 4 MiB
// (2560x1440 H.265 IDR frames) while still rejecting frames above 4 MiB.
func TestFrameAllowsUpToFourMiB(t *testing.T) {
	const twoMiB = uint32(2 << 20)
	h := Header{Version: Version, Type: Stream, Flags: FlagFirst, RequestID: 1, TotalLength: twoMiB, ChunkOffset: 0}
	encoded, err := EncodeFrame(h, []byte{1, 2, 3, 4})
	if err != nil {
		t.Fatalf("rejected 2 MiB frame: %v", err)
	}
	decoded, payload, err := DecodeFrame(encoded)
	if err != nil {
		t.Fatalf("DecodeFrame failed for 2 MiB frame: %v", err)
	}
	if decoded.TotalLength != twoMiB || len(payload) != 4 {
		t.Fatalf("unexpected decoded header/payload: %#v len=%d", decoded, len(payload))
	}

	tooBig := Header{Version: Version, Type: Stream, TotalLength: (4 << 20) + 1}
	if err := tooBig.Validate(); err == nil {
		t.Fatal("accepted a frame header larger than 4 MiB")
	}
}

func contains(haystack, needle string) bool {
	for i := 0; i+len(needle) <= len(haystack); i++ {
		if haystack[i:i+len(needle)] == needle {
			return true
		}
	}
	return false
}
