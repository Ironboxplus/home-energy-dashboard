// Package opra is the wire protocol of the browser data session: JSON control
// messages and the 36-byte binary frame (PLAN_ONDEMAND_PLAYBACK.md §2).
package opra

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
)

const (
	Version     = uint8(2)
	HeaderBytes = 36
	Magic       = "OPRA"
	MaxRead     = uint32(4 << 20)

	// MinImageWidth/MaxImageWidth bound an IMAGE request's width. Enforced by
	// the datasession handler (not Validate below, which only checks shape),
	// because "clamp" and "reject" are different responses: an out-of-range
	// width is clamped, not refused.
	MinImageWidth = 32
	MaxImageWidth = 1280
)

var (
	ErrInvalidControl = errors.New("invalid OPRA control message")
	ErrInvalidFrame   = errors.New("invalid OPRA media frame")
)

type ControlType string

const (
	Hello  ControlType = "HELLO"
	Close  ControlType = "CLOSE"
	Ping   ControlType = "PING"
	Pong   ControlType = "PONG"
	Image  ControlType = "IMAGE"
	Error  ControlType = "ERROR"
	Play   ControlType = "PLAY"
	Credit ControlType = "CREDIT"
	Stop   ControlType = "STOP"
)

const (
	VariantCopy = "copy"
	VariantH264 = "h264"
)

// StreamItem names the recording a PLAY starts in, by its scope key.
type StreamItem struct {
	Key string `json:"key"`
}

// EntryKind distinguishes a playable media entry from a still image, so a
// generic OPEN/IMAGE dispatcher never has to guess from a key's own prefix
// convention (".88" mints keys like "rec:<iso>"/"thumb:<iso>", but that
// string shape is a caller convention, not something this package parses).
type EntryKind string

const (
	KindMedia EntryKind = "media"
	KindImage EntryKind = "image"
)

// Entry is one HELLO catalog item. It deliberately carries no source/path:
// PLAN_GO2RTC_DATA.md §0.3①'s whole point is that the browser only ever
// learns opaque keys, never filesystem locations.
type Entry struct {
	Key        string    `json:"key"`
	Kind       EntryKind `json:"kind"`
	StartMs    int64     `json:"startMs,omitempty"`
	DurationMs int64     `json:"durationMs,omitempty"`
	Label      string    `json:"label,omitempty"`
}

// Control is deliberately one constrained wire shape. Empty fields are valid
// only where they make sense for the Type; Validate performs that check.
type Control struct {
	V         uint8        `json:"v"`
	Type      ControlType  `json:"type"`
	Key       string       `json:"key,omitempty"`
	Width     int          `json:"width,omitempty"`
	Entries   []Entry      `json:"entries,omitempty"`
	RequestID uint32       `json:"requestId,omitempty"`
	Code      string       `json:"code,omitempty"`
	Message   string       `json:"message,omitempty"`
	StreamID  uint32       `json:"streamId,omitempty"`
	Items     []StreamItem `json:"items,omitempty"`  // PLAY: exactly one, where it starts
	Follow    bool         `json:"follow,omitempty"` // PLAY: carry on into the scope's later recordings of that source
	StartMs   int64        `json:"startMs,omitempty"`
	Variant   string       `json:"variant,omitempty"`
	Speed     int          `json:"speed,omitempty"`
	UntilMs   int64        `json:"untilMs,omitempty"`
}

func ParseControl(data []byte) (Control, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var message Control
	if err := decoder.Decode(&message); err != nil {
		return Control{}, fmt.Errorf("%w: JSON: %v", ErrInvalidControl, err)
	}
	if decoder.More() {
		return Control{}, fmt.Errorf("%w: trailing JSON", ErrInvalidControl)
	}
	if err := message.Validate(); err != nil {
		return Control{}, err
	}
	return message, nil
}

func (message Control) Encode() ([]byte, error) {
	if err := message.Validate(); err != nil {
		return nil, err
	}
	return json.Marshal(message)
}

func (message Control) Validate() error {
	if message.V != Version {
		return fmt.Errorf("%w: unsupported version", ErrInvalidControl)
	}
	switch message.Type {
	case Hello:
		// Entries may legitimately be empty (an empty scope is still a
		// valid, if useless, session), so nothing else to require.
	case Play:
		if message.StreamID == 0 || len(message.Items) != 1 || message.StartMs < 0 {
			return fmt.Errorf("%w: invalid PLAY", ErrInvalidControl)
		}
		if message.Items[0].Key == "" {
			return fmt.Errorf("%w: PLAY item needs key", ErrInvalidControl)
		}
		if message.Variant != VariantCopy && message.Variant != VariantH264 {
			return fmt.Errorf("%w: unknown PLAY variant", ErrInvalidControl)
		}
		if message.Speed != 1 && message.Speed != 4 && message.Speed != 10 && message.Speed != 100 || message.Speed > 1 && message.Variant != VariantH264 {
			return fmt.Errorf("%w: invalid PLAY speed", ErrInvalidControl)
		}
	case Credit, Stop:
		if message.StreamID == 0 {
			return fmt.Errorf("%w: %s needs streamId", ErrInvalidControl, message.Type)
		}
	case Close, Ping, Pong:
	case Image:
		if message.RequestID == 0 || message.Key == "" || message.Width <= 0 {
			return fmt.Errorf("%w: invalid IMAGE request", ErrInvalidControl)
		}
	case Error:
		if message.Code == "" {
			return fmt.Errorf("%w: ERROR needs code", ErrInvalidControl)
		}
	default:
		return fmt.Errorf("%w: unknown type", ErrInvalidControl)
	}
	return nil
}

// ClampImageWidth applies the [MinImageWidth, MaxImageWidth] bound an IMAGE
// request's width must respect. It is a clamp, not a rejection -- a browser
// that asks for 4000px still gets an image back, just not one that large.
func ClampImageWidth(width int) int {
	if width < MinImageWidth {
		return MinImageWidth
	}
	if width > MaxImageWidth {
		return MaxImageWidth
	}
	return width
}

type FrameType uint8

const (
	Data   FrameType = 1
	End    FrameType = 2
	Fail   FrameType = 3
	Stream FrameType = 4 // a piece of a stream segment: RequestID = streamId, AbsoluteOffset = segment index
)

const (
	FlagFirst uint16 = 1 << iota
	FlagLast
)

// Header is the 36-byte binary frame header, unchanged in shape from v1 --
// only Header.Version's value moved to 2. RequestID doubles as the IMAGE
// request id when a frame travels on the opra-image channel; Generation is
// meaningless there and must be sent as 0 (see Control's own IMAGE doc in
// FORK.md's datasession section).
type Header struct {
	Version        uint8
	Type           FrameType
	Flags          uint16
	RequestID      uint32
	Generation     uint32
	AbsoluteOffset uint64
	TotalLength    uint32
	ChunkOffset    uint32
	PayloadLength  uint32
}

func (header Header) Validate() error {
	if header.Version != Version || (header.Type != Data && header.Type != End && header.Type != Fail && header.Type != Stream) {
		return ErrInvalidFrame
	}
	if header.TotalLength == 0 || header.TotalLength > MaxRead || header.ChunkOffset > header.TotalLength {
		return ErrInvalidFrame
	}
	if header.PayloadLength > header.TotalLength-header.ChunkOffset {
		return ErrInvalidFrame
	}
	if header.Type == End && header.PayloadLength != 0 {
		return ErrInvalidFrame
	}
	return nil
}

func EncodeFrame(header Header, payload []byte) ([]byte, error) {
	if uint64(len(payload)) > math.MaxUint32 {
		return nil, ErrInvalidFrame
	}
	header.PayloadLength = uint32(len(payload))
	if err := header.Validate(); err != nil {
		return nil, err
	}
	frame := make([]byte, HeaderBytes+len(payload))
	copy(frame[:4], Magic)
	frame[4] = header.Version
	frame[5] = byte(header.Type)
	binary.BigEndian.PutUint16(frame[6:8], header.Flags)
	binary.BigEndian.PutUint32(frame[8:12], header.RequestID)
	binary.BigEndian.PutUint32(frame[12:16], header.Generation)
	binary.BigEndian.PutUint64(frame[16:24], header.AbsoluteOffset)
	binary.BigEndian.PutUint32(frame[24:28], header.TotalLength)
	binary.BigEndian.PutUint32(frame[28:32], header.ChunkOffset)
	binary.BigEndian.PutUint32(frame[32:36], header.PayloadLength)
	copy(frame[HeaderBytes:], payload)
	return frame, nil
}

func DecodeFrame(frame []byte) (Header, []byte, error) {
	if len(frame) < HeaderBytes || string(frame[:4]) != Magic {
		return Header{}, nil, ErrInvalidFrame
	}
	header := Header{
		Version: frame[4], Type: FrameType(frame[5]), Flags: binary.BigEndian.Uint16(frame[6:8]),
		RequestID: binary.BigEndian.Uint32(frame[8:12]), Generation: binary.BigEndian.Uint32(frame[12:16]),
		AbsoluteOffset: binary.BigEndian.Uint64(frame[16:24]), TotalLength: binary.BigEndian.Uint32(frame[24:28]),
		ChunkOffset: binary.BigEndian.Uint32(frame[28:32]), PayloadLength: binary.BigEndian.Uint32(frame[32:36]),
	}
	if err := header.Validate(); err != nil || len(frame) != HeaderBytes+int(header.PayloadLength) {
		return Header{}, nil, ErrInvalidFrame
	}
	return header, frame[HeaderBytes:], nil
}
