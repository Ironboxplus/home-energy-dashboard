package mkv

import (
	"bytes"
	"fmt"
)

// AdoptRecordedHEVCConfig fixes, in place, the two things pkg/mp4.Muxer's
// init segment says about the video that a stricter player reads:
//
//   - h265.EncodeConfig only copies three bytes of profile_tier_level into
//     hvcC and leaves the compatibility flags' tail, the constraint flags and
//     general_level_idc zero. Chrome shrugs; the codec string a browser
//     derives from it is "hev1.1.6.L0", and Safari's MSE is not known to be
//     as forgiving. The recording's own hvcC (the Matroska CodecPrivate) has
//     the real values -- hvc1.1.6.L150.90 on `.11`'s camera -- so bytes 1-20
//     (profile space/tier/idc, compatibility flags, constraint flags, level,
//     segmentation/parallelism/chroma/bit-depth/frame-rate fields) are copied
//     over. Bytes 0 and 21-22 stay as the muxer wrote them: its NAL length
//     size (4, what ToAVCC4 converts every sample to) and its own parameter
//     set arrays follow.
//   - The sample entry is "hev1"; it becomes "hvc1", the one Apple's players
//     accept. Same four bytes, so no box size changes anywhere.
func AdoptRecordedHEVCConfig(init []byte, recorded []byte) error {
	if len(recorded) < 23 {
		return fmt.Errorf("mkv: recorded hvcC is %d bytes, too short", len(recorded))
	}
	entry := bytes.Index(init, []byte("hev1"))
	if entry >= 0 {
		copy(init[entry:], "hvc1")
	}
	at := bytes.Index(init, []byte("hvcC"))
	if at < 0 || at+4+23 > len(init) {
		return fmt.Errorf("mkv: init segment has no hvcC to fix")
	}
	payload := init[at+4:]
	copy(payload[1:21], recorded[1:21])
	return nil
}
