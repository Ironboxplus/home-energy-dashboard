//go:build cgo && nvenc

package nvenc

import "github.com/AlexxIT/go2rtc/internal/ondemand"

func init() {
	ondemand.OpenEncoder = func(hvcc []byte, speed int, dropBefore int64) (ondemand.Encoder, error) {
		m, err := Open(OpenOptions{
			StartBitrateBps: 1_500_000, FPS: 15, GOP: 15, Codec: CodecH264NVENC,
			OutWidth: 1280, OutHeight: 720, Speed: speed, Extradata: hvcc, DropBeforePTS: dropBefore,
		})
		if err != nil {
			return nil, err
		}
		return packetEncoder{m}, nil
	}
}

type packetEncoder struct{ m *Media }

func (e packetEncoder) Send(data []byte, pts int64, key bool) (bool, error) {
	return e.m.SendPacket(data, pts, key)
}
func (e packetEncoder) Flush() error { return e.m.SendEOF() }
func (e packetEncoder) Close()       { e.m.Close() }

func (e packetEncoder) Next() (au []byte, ptsUs int64, key, ok bool, err error) {
	a, ok, err := e.m.NextAU()
	return a.Data, a.PTSMicros, a.Keyframe(), ok, err
}
