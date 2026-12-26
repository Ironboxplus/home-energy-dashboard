package imagescale

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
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
