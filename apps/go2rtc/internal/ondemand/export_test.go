package ondemand

// Helpers for the GPU tests in the external test package.
type (
	Collector = collector
	CountFile = countFile
)

var (
	RealFiles    = realFiles
	SmallFiles   = smallFiles
	BigFile      = bigFile
	FileItem     = item
	SourceCounts = sourceCounts
	H264Slots    = h264Slots
)

const (
	FrameTicks = frameTicks
	VideoRate  = videoRate
	MaxH264    = maxH264
)

func (f *countFile) Read() int64 { return f.read.Load() }
