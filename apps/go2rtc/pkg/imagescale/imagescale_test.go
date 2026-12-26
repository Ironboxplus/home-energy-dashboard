package imagescale

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"strings"
	"testing"
)

// realJPEG builds an actual decodable JPEG of the given size -- no fixture
// files, no stand-in bytes, so every test below exercises the real
// image/jpeg codec and golang.org/x/image/draw scaler, never a stub.
func realJPEG(t *testing.T, width, height int) []byte {
	t.Helper()
	source := image.NewNRGBA(image.Rect(0, 0, width, height))
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			source.Set(x, y, color.NRGBA{R: uint8(x % 256), G: uint8(y % 256), B: 128, A: 255})
		}
	}
	var buffer bytes.Buffer
	if err := jpeg.Encode(&buffer, source, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatalf("encode fixture JPEG: %v", err)
	}
	return buffer.Bytes()
}

// --- ScaleToWidth: pure geometry, no codec involved ---

func TestScaleToWidthPreservesAspectRatio(t *testing.T) {
	// The real, measured trickplay/thumbnail dimensions (896x504) scaled to
	// the real, measured default list width (240).
	source := image.NewNRGBA(image.Rect(0, 0, 896, 504))
	scaled := ScaleToWidth(source, 240)
	bounds := scaled.Bounds()
	if bounds.Dx() != 240 {
		t.Fatalf("scaled width = %d, want 240", bounds.Dx())
	}
	wantHeight := 135 // round(504 * 240 / 896)
	if bounds.Dy() != wantHeight {
		t.Fatalf("scaled height = %d, want %d (aspect ratio not preserved)", bounds.Dy(), wantHeight)
	}
}

func TestScaleToWidthNeverUpscales(t *testing.T) {
	source := image.NewNRGBA(image.Rect(0, 0, 100, 50))
	scaled := ScaleToWidth(source, 240)
	if scaled.Bounds().Dx() != 100 {
		t.Fatalf("scaled width = %d, want the untouched source width 100 (never upscale)", scaled.Bounds().Dx())
	}
}

func TestScaleToWidthRejectsNonPositiveWidth(t *testing.T) {
	source := image.NewNRGBA(image.Rect(0, 0, 896, 504))
	scaled := ScaleToWidth(source, 0)
	if scaled.Bounds().Dx() != 896 {
		t.Fatalf("width<=0 must return the source untouched, got width %d", scaled.Bounds().Dx())
	}
}

// --- Encode: real decode, real scale, real re-encode ---

func TestEncodeDecodesScalesAndReencodesARealJPEG(t *testing.T) {
	raw := realJPEG(t, 896, 504)
	scaled, err := Encode(raw, 240)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := jpeg.Decode(bytes.NewReader(scaled))
	if err != nil {
		t.Fatalf("Encode's own output did not decode as JPEG: %v", err)
	}
	if decoded.Bounds().Dx() != 240 {
		t.Fatalf("encoded width = %d, want 240", decoded.Bounds().Dx())
	}
}

func TestEncodeNeverUpscalesEndToEnd(t *testing.T) {
	raw := realJPEG(t, 100, 50)
	scaled, err := Encode(raw, 240)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := jpeg.Decode(bytes.NewReader(scaled))
	if err != nil {
		t.Fatal(err)
	}
	if decoded.Bounds().Dx() != 100 {
		t.Fatalf("encoded width = %d, want the untouched source width 100", decoded.Bounds().Dx())
	}
}

func TestEncodeRejectsAnUndecodableSource(t *testing.T) {
	if _, err := Encode([]byte("not an image"), 240); err == nil {
		t.Fatal("accepted undecodable source bytes")
	}
}

func TestEncodeRejectsEmptyAndOversizedSources(t *testing.T) {
	if _, err := Encode(nil, 240); err == nil {
		t.Fatal("accepted an empty source")
	}
	oversized := make([]byte, MaxSourceBytes+1)
	if _, err := Encode(oversized, 240); err == nil {
		t.Fatal("accepted a source past MaxSourceBytes")
	}
}

func pngChunk(typ string, data []byte) []byte {
	var buf bytes.Buffer
	_ = binary.Write(&buf, binary.BigEndian, uint32(len(data)))
	buf.WriteString(typ)
	buf.Write(data)
	crc := crc32.NewIEEE()
	_, _ = crc.Write([]byte(typ))
	_, _ = crc.Write(data)
	_ = binary.Write(&buf, binary.BigEndian, crc.Sum32())
	return buf.Bytes()
}

// Regression test for M3: Encode must inspect image.DecodeConfig and reject
// oversized dimensions (>8192 per side or >32M total pixels) before allocating
// full decoded pixel buffers.
func TestEncodeRejectsDecompressionBombDimensions(t *testing.T) {
	t.Run("dimension exceeds 8192", func(t *testing.T) {
		// Real, tiny 9000x2 paletted PNG (~200 bytes) so old code actually decodes it.
		img := image.NewPaletted(image.Rect(0, 0, 9000, 2), color.Palette{color.Black, color.White})
		var buf bytes.Buffer
		if err := png.Encode(&buf, img); err != nil {
			t.Fatalf("encode 9000x2 PNG: %v", err)
		}
		if _, err := Encode(buf.Bytes(), 240); err == nil {
			t.Fatal("accepted 9000x2 PNG past 8192 width limit")
		} else if !strings.Contains(err.Error(), "dimensions out of bounds") {
			t.Fatalf("unexpected error for 9000x2 PNG: %v", err)
		}
	})

	t.Run("total pixels exceed 32M", func(t *testing.T) {
		// Minimal PNG header declaring 6000x6000 (36M pixels) with IHDR only;
		// DecodeConfig reads IHDR before any pixel allocation happens.
		var ihdr [13]byte
		binary.BigEndian.PutUint32(ihdr[0:4], 6000)
		binary.BigEndian.PutUint32(ihdr[4:8], 6000)
		ihdr[8] = 8 // bit depth
		ihdr[9] = 2 // RGB
		var raw bytes.Buffer
		raw.Write([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'})
		raw.Write(pngChunk("IHDR", ihdr[:]))
		raw.Write(pngChunk("IEND", nil))

		_, err := Encode(raw.Bytes(), 240)
		if err == nil {
			t.Fatal("accepted 6000x6000 PNG header")
		}
		if !strings.Contains(err.Error(), "dimensions out of bounds") {
			t.Fatalf("expected dimensions out of bounds from DecodeConfig guard, got: %v", err)
		}
	})
}
