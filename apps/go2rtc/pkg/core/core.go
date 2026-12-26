package core

import "encoding/json"

const (
	DirectionRecvonly = "recvonly"
	DirectionSendonly = "sendonly"
	DirectionSendRecv = "sendrecv"
)

const (
	KindVideo = "video"
	KindAudio = "audio"
)

const (
	CodecH264 = "H264" // payloadType: 96
	CodecH265 = "H265"
	CodecVP8  = "VP8"
	CodecVP9  = "VP9"
	CodecAV1  = "AV1"
	CodecJPEG = "JPEG" // payloadType: 26
	CodecRAW  = "RAW"

	CodecPCMU = "PCMU" // payloadType: 0
	CodecPCMA = "PCMA" // payloadType: 8
	CodecAAC  = "MPEG4-GENERIC"
	CodecOpus = "OPUS" // payloadType: 111
	CodecG722 = "G722"
	CodecMP3  = "MPA" // payload: 14, aka MPEG-1 Layer III
	CodecPCM  = "L16" // Linear PCM (big endian)

	CodecPCML = "PCML" // Linear PCM (little endian)

	CodecELD  = "ELD" // AAC-ELD
	CodecFLAC = "FLAC"

	CodecAll = "ALL"
	CodecAny = "ANY"
)

const PayloadTypeRAW byte = 255

// KeyframeRequester is an OPTIONAL capability a core.Producer may implement
// to accept a request for a fresh keyframe (IDR) on its next encoded access
// unit. It is deliberately not a method on the Producer interface itself:
// dozens of existing Producer implementations (RTSP, exec, mpegts, ...) have
// no encoder to ask, and adding a required no-op method to all of them for
// one caller's benefit is exactly the kind of interface-widening upstream
// merges would collide with (PLAN_GO2RTC.md §5.1 "新增文件优于改动既有文件"
// applies to interfaces too). Callers that DO have a reason to ask -- e.g.
// PLAN_GO2RTC.md WP4's PLI-driven IDR limiter -- type-assert for it instead,
// the same pattern this package's own Info interface already establishes
// (see e.g. internal/exec/exec.go's `prod.(core.Info)`).
//
// pkg/nvenc.Producer (PLAN_GO2RTC.md WP3) is the first implementer, by
// forwarding to its AUSource -- see that package for the concrete method.
// The method name matches apps/camd/internal/media.Media.RequestIDR
// verbatim (camd is retired and this path no longer exists, see git
// history), not a fresh "RequestKeyframe" coinage, so WP3b's adapter over
// that exact type needs no renaming.
type KeyframeRequester interface {
	RequestIDR() error
}

// BitrateSetter is an OPTIONAL capability a core.Producer may implement to
// accept a runtime target bitrate change. Optional for the same reason
// KeyframeRequester above is: most Producer implementations have no encoder
// to steer, and PLAN_GO2RTC.md WP4's bitrate control loop needs a hook into
// only the ones that do (pkg/nvenc.Producer) without widening the Producer
// interface every other implementation must satisfy.
//
// SetBitrate does not rate-limit or apply hysteresis itself -- same
// no-smoothing contract as apps/camd/internal/media.Media.SetBitrate, which
// this mirrors verbatim so WP3b's adapter needs no translation layer.
// Callers implementing WP4's deadband (internal/control.BitrateController in
// apps/camd) must apply it before calling this.
type BitrateSetter interface {
	SetBitrate(bps int) error
}

type Producer interface {
	// GetMedias - return Media(s) with local Media.Direction:
	// - recvonly for Producer Video/Audio
	// - sendonly for Producer backchannel
	GetMedias() []*Media

	// GetTrack - return Receiver, that can only produce rtp.Packet(s)
	GetTrack(media *Media, codec *Codec) (*Receiver, error)

	// Deprecated: rename to Run()
	Start() error

	// Deprecated: rename to Close()
	Stop() error
}

type Consumer interface {
	// GetMedias - return Media(s) with local Media.Direction:
	// - sendonly for Consumer Video/Audio
	// - recvonly for Consumer backchannel
	GetMedias() []*Media

	AddTrack(media *Media, codec *Codec, track *Receiver) error

	// Deprecated: rename to Close()
	Stop() error
}

type Mode byte

const (
	ModeActiveProducer Mode = iota + 1 // typical source (client)
	ModePassiveConsumer
	ModePassiveProducer
	ModeActiveConsumer
)

func (m Mode) String() string {
	switch m {
	case ModeActiveProducer:
		return "active producer"
	case ModePassiveConsumer:
		return "passive consumer"
	case ModePassiveProducer:
		return "passive producer"
	case ModeActiveConsumer:
		return "active consumer"
	}
	return "unknown"
}

func (m Mode) MarshalJSON() ([]byte, error) {
	return json.Marshal(m.String())
}
