package mkv

import (
	"encoding/binary"
	"fmt"
	"strconv"
	"strings"
)

// ParseHVCC extracts the VPS/SPS/PPS NAL units (raw, no length prefix) out
// of a Matroska CodecPrivate blob for CodecID V_MPEGH/ISO/HEVC, which is a
// standard ISO/IEC 14496-15 HEVCDecoderConfigurationRecord ("hvcC") --
// Matroska stores this box's content verbatim as CodecPrivate, so there is
// no Matroska-specific framing to undo first. lengthSize is
// general_length_size_minus_one+1: how many bytes prefix each NAL unit
// inside the actual SimpleBlock frame data (commonly 4; see ToAVCC4 for why
// this matters).
func ParseHVCC(hvcc []byte) (vps, sps, pps []byte, lengthSize int, err error) {
	if len(hvcc) < 23 {
		return nil, nil, nil, 0, fmt.Errorf("mkv: hvcC too short (%d bytes)", len(hvcc))
	}
	if hvcc[0] != 1 {
		return nil, nil, nil, 0, fmt.Errorf("mkv: unsupported hvcC configurationVersion %d", hvcc[0])
	}
	lengthSize = int(hvcc[21]&0x03) + 1
	numArrays := int(hvcc[22])
	b := hvcc[23:]
	for i := 0; i < numArrays; i++ {
		if len(b) < 3 {
			return nil, nil, nil, 0, fmt.Errorf("mkv: truncated hvcC array header")
		}
		nalType := b[0] & 0x3F
		numNalus := int(binary.BigEndian.Uint16(b[1:3]))
		b = b[3:]
		for j := 0; j < numNalus; j++ {
			if len(b) < 2 {
				return nil, nil, nil, 0, fmt.Errorf("mkv: truncated hvcC nalu length")
			}
			nalLen := int(binary.BigEndian.Uint16(b[:2]))
			b = b[2:]
			if len(b) < nalLen {
				return nil, nil, nil, 0, fmt.Errorf("mkv: truncated hvcC nalu data")
			}
			nalu := b[:nalLen]
			b = b[nalLen:]
			switch nalType {
			case 32:
				vps = nalu
			case 33:
				sps = nalu
			case 34:
				pps = nalu
			}
		}
	}
	if vps == nil || sps == nil || pps == nil {
		return nil, nil, nil, 0, fmt.Errorf("mkv: hvcC missing VPS/SPS/PPS (vps=%v sps=%v pps=%v)", vps != nil, sps != nil, pps != nil)
	}
	return vps, sps, pps, lengthSize, nil
}

// ToAVCC4 rewrites a sequence of length-prefixed NAL units (as Matroska
// stores them, prefix width = lengthSize, per ParseHVCC's return) into the
// fixed 4-byte-length-prefixed form pkg/h265.IsKeyframe and pkg/mp4's mdat
// samples assume. A no-op (zero-copy) when lengthSize is already 4, the
// overwhelmingly common case for real encoders.
func ToAVCC4(data []byte, lengthSize int) ([]byte, error) {
	if lengthSize == 4 {
		return data, nil
	}
	if lengthSize < 1 || lengthSize > 4 {
		return nil, fmt.Errorf("mkv: unsupported NAL length size %d", lengthSize)
	}
	out := make([]byte, 0, len(data)+len(data)/8+4)
	for len(data) > 0 {
		if len(data) < lengthSize {
			return nil, fmt.Errorf("mkv: truncated NAL length prefix")
		}
		var n int
		for i := 0; i < lengthSize; i++ {
			n = n<<8 | int(data[i])
		}
		data = data[lengthSize:]
		if len(data) < n {
			return nil, fmt.Errorf("mkv: truncated NAL data")
		}
		var hdr [4]byte
		binary.BigEndian.PutUint32(hdr[:], uint32(n))
		out = append(out, hdr[:]...)
		out = append(out, data[:n]...)
		data = data[n:]
	}
	return out, nil
}

// HEVCCodecString computes the RFC 6381 codec-parameter string for an HEVC
// stream directly from its hvcC bytes (ParseHVCC's input, not its output --
// this reads the general_profile_space/tier/profile_idc/compatibility/
// constraint/level fields at fixed hvcC offsets 1..12, per ISO/IEC 14496-15
// §8.3.3.2). Deliberately independent of pkg/mp4/mime.go's MimeH265, which
// hardcodes "hvc1.1.6.L153.B0" for every H.265 stream regardless of its real
// profile/level (fine for go2rtc's live nvenc tiers, which always encode at
// the same fixed profile/level -- not fine here, where the source is
// whatever Agent DVR's own encoder happened to pick).
func HEVCCodecString(hvcc []byte) (string, error) {
	if len(hvcc) < 13 {
		return "", fmt.Errorf("mkv: hvcC too short for codec string (%d bytes)", len(hvcc))
	}
	b1 := hvcc[1]
	profileSpace := b1 >> 6
	tierFlag := (b1 >> 5) & 1
	profileIDC := b1 & 0x1F

	compat := binary.BigEndian.Uint32(hvcc[2:6])
	var reversed uint32
	v := compat
	for i := 0; i < 32; i++ {
		reversed = reversed<<1 | (v & 1)
		v >>= 1
	}

	var spacePrefix string
	switch profileSpace {
	case 1:
		spacePrefix = "A"
	case 2:
		spacePrefix = "B"
	case 3:
		spacePrefix = "C"
	}

	tier := "L"
	if tierFlag == 1 {
		tier = "H"
	}
	level := hvcc[12]

	constraint := hvcc[6:12]
	end := len(constraint)
	for end > 0 && constraint[end-1] == 0 {
		end--
	}
	var parts []string
	for _, c := range constraint[:end] {
		parts = append(parts, strings.ToUpper(strconv.FormatUint(uint64(c), 16)))
	}

	s := fmt.Sprintf("hvc1.%s%d.%s.%s%d", spacePrefix, profileIDC, strconv.FormatUint(uint64(reversed), 16), tier, level)
	if len(parts) > 0 {
		s += "." + strings.Join(parts, ".")
	}
	return s, nil
}

// aacObjectType decodes the 5-bit (or extended, 5+6-bit escape) audioObjectType
// at the start of an AAC AudioSpecificConfig -- Matroska's CodecPrivate for
// A_AAC is exactly this blob, unwrapped. Falls back to 2 (AAC-LC, what every
// real source this package has seen uses) if asc is too short to parse.
func aacObjectType(asc []byte) int {
	if len(asc) < 1 {
		return 2
	}
	v := int(asc[0] >> 3)
	if v == 31 && len(asc) >= 2 {
		return 32 + (int(asc[0]&0x07)<<3 | int(asc[1]>>5))
	}
	return v
}

func AACCodecString(asc []byte) string {
	return fmt.Sprintf("mp4a.40.%d", aacObjectType(asc))
}
