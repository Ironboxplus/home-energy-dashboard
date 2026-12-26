package audiotranscode

import (
	"errors"
	"testing"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/pion/rtp"
	"github.com/stretchr/testify/require"
)

type fakeSource struct {
	packets [][]byte
	pos     int
}

func (f *fakeSource) ReadPacket() ([]byte, error) {
	if f.pos >= len(f.packets) {
		return nil, errors.New("fakeSource: exhausted")
	}
	p := f.packets[f.pos]
	f.pos++
	return p, nil
}

func captureReceiver(t *testing.T, prod *Producer) (*core.Receiver, <-chan *rtp.Packet) {
	t.Helper()
	require.Len(t, prod.Medias, 1)
	media := prod.Medias[0]
	require.Len(t, media.Codecs, 1)

	receiver, err := prod.GetTrack(media, media.Codecs[0])
	require.NoError(t, err)

	ch := make(chan *rtp.Packet, 64)
	receiver.AppendChild(&core.Node{
		Input: func(packet *core.Packet) { ch <- packet },
	})
	return receiver, ch
}

func TestOpenBuildsOneOpus48kMedia(t *testing.T) {
	prod := Open(&fakeSource{})
	require.Len(t, prod.Medias, 1)
	media := prod.Medias[0]
	require.Equal(t, core.KindAudio, media.Kind)
	require.Equal(t, core.DirectionRecvonly, media.Direction)
	require.Len(t, media.Codecs, 1)

	codec := media.Codecs[0]
	require.Equal(t, core.CodecOpus, codec.Name)
	require.Equal(t, uint32(48000), codec.ClockRate)
	// Signalled as /2 like every Opus in SDP (RFC 7587), though the payload is mono.
	require.Equal(t, uint8(2), codec.Channels)
	require.Equal(t, core.PayloadTypeRAW, codec.PayloadType)
}

func TestStartForwardsEveryPacketUntilTheSourceErrors(t *testing.T) {
	packets := [][]byte{{0x01, 0x02}, {0x03, 0x04, 0x05}, {0x06}}
	prod := Open(&fakeSource{packets: packets})
	_, ch := captureReceiver(t, prod)

	err := prod.Start()
	require.Error(t, err)
	require.Contains(t, err.Error(), "exhausted")

	for i, want := range packets {
		select {
		case pkt := <-ch:
			require.Equal(t, want, pkt.Payload, "packet %d", i)
		default:
			t.Fatalf("packet %d never arrived", i)
		}
	}
	require.Equal(t, 2+3+1, prod.Recv)
}

// TOC bytes (RFC 6716 §3.1): config<<3 | stereo<<2 | code.
const (
	celt20msOneFrame  = 31<<3 | 0 // CELT fullband 20 ms, code 0
	celt10msTwoFrames = 30<<3 | 1 // CELT fullband 10 ms, code 1 (two equal frames)
	silk60msCode3     = 3<<3 | 3  // SILK narrowband 60 ms, code 3 (count in byte 1)
)

func TestPacketSamples48kReadsTheTOC(t *testing.T) {
	require.Equal(t, uint32(960), PacketSamples48k([]byte{celt20msOneFrame, 0xAA}))
	require.Equal(t, uint32(960), PacketSamples48k([]byte{celt10msTwoFrames, 0xAA}))
	require.Equal(t, uint32(2*2880), PacketSamples48k([]byte{silk60msCode3, 2, 0xAA}))
	require.Equal(t, uint32(960), PacketSamples48k(nil), "empty packet counts as one 20 ms frame")
}

// The RTP clock must advance by the sound each packet holds, not by when
// the packet happened to come out: here all three are produced back to back
// (a burst), and still land 20 ms / 20 ms / 40 ms apart on the 48 kHz clock.
func TestStartStampsBySamplesNotByWallClock(t *testing.T) {
	packets := [][]byte{{celt20msOneFrame, 1}, {celt20msOneFrame, 2}, {silk60msCode3, 1, 3}, {celt20msOneFrame, 4}}
	prod := Open(&fakeSource{packets: packets})
	_, ch := captureReceiver(t, prod)
	require.Error(t, prod.Start())

	want := []uint32{0, 960, 1920, 1920 + 2880}
	for i := range packets {
		pkt := <-ch
		require.Equal(t, want[i], pkt.Timestamp, "packet %d", i)
	}
}

func TestStartDoesNotBlockOrPanicWithNoReceiverAttached(t *testing.T) {
	prod := Open(&fakeSource{packets: [][]byte{{0x01}}})
	err := prod.Start()
	require.Error(t, err) // source exhausted after its one packet -- must not panic on the empty-Receivers path
}

// A WebRTC consumer lists OPUS/48000/2 first (every browser offers opus/48000/2).
// The producer must match it through the same Media.MatchMedia -> Codec.Match
// path the stream/answer logic uses; declared as /1 it did not, and the
// browser's audio line came back a=inactive.
func TestOpenMatchesAWebRTCConsumersOpus(t *testing.T) {
	prod := Open(&fakeSource{})
	consumer := &core.Media{
		Kind:      core.KindAudio,
		Direction: core.DirectionSendonly,
		Codecs: []*core.Codec{
			{Name: core.CodecOpus, ClockRate: 48000, Channels: 2},
			{Name: core.CodecG722, ClockRate: 8000},
			{Name: core.CodecPCMU, ClockRate: 8000},
			{Name: core.CodecPCMA, ClockRate: 8000},
		},
	}
	got, remote := prod.Medias[0].MatchMedia(consumer)
	require.NotNil(t, got, "the transcoded Opus must match the browser's OPUS/48000/2")
	require.Equal(t, core.CodecOpus, got.Name)
	require.Equal(t, core.CodecOpus, remote.Name)
	require.Equal(t, uint8(2), remote.Channels)

	// And the reverse direction, as a consumer-first match runs it.
	back, _ := consumer.MatchMedia(prod.Medias[0])
	require.NotNil(t, back)

	// An RTSP consumer asks for ANY and still matches.
	rtsp := &core.Media{Kind: core.KindAudio, Direction: core.DirectionSendonly, Codecs: []*core.Codec{{Name: core.CodecAny}}}
	require.NotNil(t, prod.Medias[0].MatchCodec(rtsp.Codecs[0]))
}

// What reaches a WebRTC consumer is the marshalled packet: version bits 10
// (RTP version 2), or the browser drops it. Opus has no repacketiser on that
// path to build the header for us, and pkg/webrtc.Track fills in only the
// SSRC, payload type and sequence number.
func TestStartEmitsVersion2RTPThatAWebRTCSenderCanSend(t *testing.T) {
	prod := Open(&fakeSource{packets: [][]byte{{0x78, 0x01, 0x02}, {0x78, 0x03}}})
	_, ch := captureReceiver(t, prod)
	require.Error(t, prod.Start())
	var previous uint32
	for i := 0; i < 2; i++ {
		pkt := <-ch
		raw, err := pkt.Marshal()
		require.NoError(t, err)
		require.Equal(t, byte(2), raw[0]>>6, "RTP version bits of packet %d (first byte 0x%02x)", i, raw[0])
		require.False(t, pkt.Marker, "no marker on a continuous Opus stream")
		if i > 0 {
			require.Greater(t, pkt.Timestamp, previous, "the 48 kHz clock advances")
		}
		previous = pkt.Timestamp
	}
}
