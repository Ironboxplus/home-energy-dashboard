// Package imagescale is the decode/scale/re-encode step ported from
// apps/opera-media-agent/internal/thumbnail/poller.go's ScaleToWidth and
// defaultDecodeAndScale (PLAN_GO2RTC_DATA.md §1.2). It has no knowledge of
// OPRA, a Catalog, or a data channel -- internal/datasession's Catalog
// implementation calls Encode from its own Image(key, width) method, after
// scopedfs has resolved and opened the source file.
package imagescale

import (
	"bytes"
	"fmt"
	"image"
	_ "image/gif" // register decoders alongside jpeg/png; every real source today is a jpg, but a future frame format should not silently fail to decode
	"image/jpeg"
	_ "image/png"

	"golang.org/x/image/draw"
)

// MaxSourceBytes is a ceiling on a malfunction, not a budget: real stored
// frames measure tens to a couple hundred KB. Anything far past that is
// refused before it is even decoded.
const MaxSourceBytes = 8 * 1024 * 1024

// MaxDimension and MaxPixels guard against decompression bombs (tiny headers
// declaring huge pixel buffers) before image.Decode allocates memory.
const (
	MaxDimension = 8192
	MaxPixels    = 32_000_000
)

// Quality is the re-encode's JPEG quality. Matches poller.go's own constant
// (85) rather than a deployment knob: a per-request quality dial would let a
// scope entry's width parameter (already clamped) get a second, unbounded
// way to inflate the size of a supposedly-small response.
const Quality = 85

// Encode decodes raw (any format image/jpeg, image/png or image/gif's
// decoders recognize), scales it to width preserving aspect ratio, and
// re-encodes as JPEG. Returns an error, never a synthesized image, if raw is
// oversized or fails to decode -- a caller (Session.serveImage) turns that
// into an honest ERROR control message, not a placeholder.
func Encode(raw []byte, width int) ([]byte, error) {
	if len(raw) == 0 || len(raw) > MaxSourceBytes {
		return nil, fmt.Errorf("imagescale: source size out of bounds")
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("imagescale: decode source config: %w", err)
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > MaxDimension || cfg.Height > MaxDimension || int64(cfg.Width)*int64(cfg.Height) > MaxPixels {
		return nil, fmt.Errorf("imagescale: source dimensions out of bounds (%dx%d)", cfg.Width, cfg.Height)
	}
	source, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("imagescale: decode source: %w", err)
	}
	scaled := ScaleToWidth(source, width)
	var buffer bytes.Buffer
	if err := jpeg.Encode(&buffer, scaled, &jpeg.Options{Quality: Quality}); err != nil {
		return nil, fmt.Errorf("imagescale: encode scaled image: %w", err)
	}
	return buffer.Bytes(), nil
}

// ScaleToWidth preserves aspect ratio and never upscales: a requested width
// at or above the source's own width returns the source untouched -- the
// original frame is already the ceiling.
func ScaleToWidth(source image.Image, width int) image.Image {
	bounds := source.Bounds()
	sourceWidth, sourceHeight := bounds.Dx(), bounds.Dy()
	if width <= 0 || sourceWidth <= 0 || width >= sourceWidth {
		return source
	}
	height := (sourceHeight*width + sourceWidth/2) / sourceWidth // round to nearest, not truncate
	if height < 1 {
		height = 1
	}
	destination := image.NewRGBA(image.Rect(0, 0, width, height))
	draw.CatmullRom.Scale(destination, destination.Bounds(), source, bounds, draw.Over, nil)
	return destination
}
