package ondemand

import (
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"

	"github.com/AlexxIT/go2rtc/internal/ondemand/mp4r"
	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/AlexxIT/go2rtc/pkg/mp4"
)

// mp4Item passes an H.264 + AAC MP4 through (opera): samples keep the file's
// own decode and composition times, shifted to follow the previous item.
func (r *run) mp4Item(index int, item Item, f File) error {
	mf, err := mp4r.Open(f, int64(f.Size()))
	if err != nil {
		return fmt.Errorf("%w: %v", ErrUnsupported, err)
	}
	v, a := mf.Video, mf.Audio
	if r.req.H264 || r.speed != 1 || len(v.Config) < 7 || v.Config[4]&3 != 3 {
		return fmt.Errorf("%w: mp4 plays as copy with 4-byte NAL lengths", ErrUnsupported)
	}
	if !r.w.started {
		init, mime, err := avcInit(v, a)
		if err != nil {
			return err
		}
		if err := r.w.start(init, mime); err != nil {
			return err
		}
	}
	start := 0
	if index == 0 {
		start = v.Find(r.req.StartMs)
	}
	vs := v.Samples
	dts0 := vs[start].Dts
	r.w.parts = append(r.w.parts, part{index: index, key: item.Key, source: v.SourceMs(vs[start]), min: r.vOff})

	var as []mp4r.Sample
	var aOff int64
	ia := 0
	if a != nil {
		as = a.Samples
		for ia < len(as) && as[ia].Dts*v.Timescale < dts0*a.Timescale {
			ia++
		}
		aOff = r.vOff * a.SampleRate / videoRate
	}
	iv, end := start, r.vOff
	for iv < len(vs) || ia < len(as) {
		if err := r.ctx.Err(); err != nil {
			return err
		}
		if ia >= len(as) || iv < len(vs) && vs[iv].Dts*a.Timescale <= as[ia].Dts*v.Timescale {
			s := vs[iv]
			ts := r.vOff + (s.Dts-dts0)*videoRate/v.Timescale
			dur := int64(frameTicks)
			if iv+1 < len(vs) {
				dur = (vs[iv+1].Dts - s.Dts) * videoRate / v.Timescale
			}
			if err := r.req.Credit.wait(r.ctx, ts*1000/videoRate, r.w.flush); err != nil {
				return err
			}
			data, err := mf.Bytes(v, iv)
			if err != nil {
				return err
			}
			if err := r.w.video(ts, uint32(max(dur, 1)), uint32(max(s.Cts, 0)*videoRate/v.Timescale), s.Key, data); err != nil {
				return err
			}
			end = ts + dur
			iv++
			continue
		}
		data, err := mf.Bytes(a, ia)
		if err != nil {
			return err
		}
		if err := r.w.audio(aOff+(as[ia].Dts*a.SampleRate/a.Timescale-dts0*a.SampleRate/v.Timescale), data); err != nil {
			return err
		}
		ia++
	}
	r.vOff = end
	return nil
}

// avcInit builds the init segment and mime from the avcC record and the AAC config.
func avcInit(v, a *mp4r.Track) (init []byte, mime string, err error) {
	sps, pps, err := avcParameterSets(v.Config)
	if err != nil {
		return nil, "", fmt.Errorf("%w: %v", ErrUnsupported, err)
	}
	fmtp := fmt.Sprintf("packetization-mode=1;profile-level-id=%02x%02x%02x;sprop-parameter-sets=%s,%s",
		v.Config[1], v.Config[2], v.Config[3], base64.StdEncoding.EncodeToString(sps), base64.StdEncoding.EncodeToString(pps))
	codecs := []*core.Codec{{Name: core.CodecH264, ClockRate: videoRate, FmtpLine: fmtp, PayloadType: core.PayloadTypeRAW}}
	if a != nil {
		codecs = append(codecs, aacCodec(a.Config, a.SampleRate, a.Channels))
	}
	m := &mp4.Muxer{}
	for _, c := range codecs {
		m.AddTrack(c)
	}
	init, err = m.GetInit()
	return init, mp4.ContentType(codecs), err
}

func avcParameterSets(c []byte) (sps, pps []byte, err error) {
	short := errors.New("avcC too short")
	p := 6
	if len(c) < p || c[5]&0x1f == 0 || len(c) < p+2 {
		return nil, nil, short
	}
	n := int(binary.BigEndian.Uint16(c[p:]))
	if len(c) < p+2+n+3 {
		return nil, nil, short
	}
	sps = c[p+2 : p+2+n]
	p += 2 + n
	if c[p] == 0 || len(c) < p+3 {
		return nil, nil, short
	}
	n = int(binary.BigEndian.Uint16(c[p+1:]))
	if len(c) < p+3+n {
		return nil, nil, short
	}
	return sps, c[p+3 : p+3+n], nil
}
