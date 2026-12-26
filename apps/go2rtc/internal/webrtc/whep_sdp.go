package webrtc

// Ported from apps/camd/internal/whep/sdp.go (PLAN_GO2RTC.md WP1), which
// itself was ported from agriculture's
// embed/orangepi/webrtc/pion_whep/whep/sdp.go. This is SDP/trickle-ICE
// fragment plumbing (RFC 8842-style application/trickle-ice-sdpfrag
// encode/decode, ICE credential extraction/replacement for restart) with no
// codec-specific logic anywhere in it -- go2rtc's own multi-codec support
// (H264/H265/VP8/VP9/AV1/Opus/...) needed zero changes here, same as it
// needed none in camd for the H.264/H.265 split.
import (
	"fmt"
	"strconv"
	"strings"

	"github.com/pion/sdp/v3"
	pion "github.com/pion/webrtc/v4"
)

const trickleICEContentType = "application/trickle-ice-sdpfrag"

type iceFragment struct {
	Attributes []sdp.Attribute
	Medias     []*sdp.MediaDescription
}

func (f *iceFragment) unmarshal(body []byte) error {
	prefix := []byte("v=0\r\no=- 0 0 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n")
	var description sdp.SessionDescription
	if err := description.Unmarshal(append(prefix, body...)); err != nil {
		return err
	}
	f.Attributes = description.Attributes
	f.Medias = description.MediaDescriptions
	return nil
}

func (f iceFragment) marshal() ([]byte, error) {
	var out strings.Builder
	writeAttribute := func(attribute sdp.Attribute) {
		out.WriteString("a=" + attribute.Key)
		if attribute.Value != "" {
			out.WriteString(":" + attribute.Value)
		}
		out.WriteString("\r\n")
	}
	for _, attribute := range f.Attributes {
		writeAttribute(attribute)
	}
	for _, media := range f.Medias {
		out.WriteString("m=" + media.MediaName.String() + "\r\n")
		for _, attribute := range media.Attributes {
			writeAttribute(attribute)
		}
	}
	return []byte(out.String()), nil
}

func (f iceFragment) credentials() (string, string, bool) {
	for _, media := range f.Medias {
		ufrag, _ := media.Attribute("ice-ufrag")
		password, _ := media.Attribute("ice-pwd")
		if ufrag != "" && password != "" {
			return ufrag, password, true
		}
	}
	var ufrag, password string
	for _, attribute := range f.Attributes {
		switch attribute.Key {
		case "ice-ufrag":
			ufrag = attribute.Value
		case "ice-pwd":
			password = attribute.Value
		}
	}
	return ufrag, password, ufrag != "" && password != ""
}

func (f iceFragment) candidates() ([]pion.ICECandidateInit, error) {
	var out []pion.ICECandidateInit
	for _, media := range f.Medias {
		mid, ok := media.Attribute("mid")
		if !ok || mid == "" {
			return nil, fmt.Errorf("trickle fragment has a media section without mid")
		}
		for _, attribute := range media.Attributes {
			if attribute.Key != "candidate" {
				continue
			}
			candidateMid := mid
			candidate := pion.ICECandidateInit{Candidate: "candidate:" + attribute.Value, SDPMid: &candidateMid}
			if index, err := strconv.ParseUint(mid, 10, 16); err == nil {
				lineIndex := uint16(index)
				candidate.SDPMLineIndex = &lineIndex
			}
			out = append(out, candidate)
		}
	}
	return out, nil
}

func descriptionCredentials(raw string) (string, string, error) {
	var description sdp.SessionDescription
	if err := description.Unmarshal([]byte(raw)); err != nil {
		return "", "", err
	}
	for _, media := range description.MediaDescriptions {
		ufrag, _ := media.Attribute("ice-ufrag")
		password, _ := media.Attribute("ice-pwd")
		if ufrag != "" && password != "" {
			return ufrag, password, nil
		}
	}
	var ufrag, password string
	for _, attribute := range description.Attributes {
		switch attribute.Key {
		case "ice-ufrag":
			ufrag = attribute.Value
		case "ice-pwd":
			password = attribute.Value
		}
	}
	if ufrag == "" || password == "" {
		return "", "", fmt.Errorf("SDP has no ICE credentials")
	}
	return ufrag, password, nil
}

// replaceCredentials rewrites raw's ice-ufrag/ice-pwd in place and strips
// every existing candidate line. whepPatch uses this to turn a WHEP client's
// ICE-restart trickle fragment (which per RFC 9725 carries only the NEW
// ice-ufrag/pwd, not a full re-offer) into a complete SDP offer pion can
// accept via SetRemoteDescription: it starts from the ORIGINAL offer this
// session already negotiated (same m-lines, same codecs, same track
// bindings) and swaps in only what actually changed.
func replaceCredentials(raw, ufrag, password string) (string, error) {
	var description sdp.SessionDescription
	if err := description.Unmarshal([]byte(raw)); err != nil {
		return "", err
	}
	replacedUfrag, replacedPassword := false, false
	description.Attributes = stripICECandidates(description.Attributes)
	for index := range description.Attributes {
		switch description.Attributes[index].Key {
		case "ice-ufrag":
			description.Attributes[index].Value = ufrag
			replacedUfrag = true
		case "ice-pwd":
			description.Attributes[index].Value = password
			replacedPassword = true
		}
	}
	for _, media := range description.MediaDescriptions {
		media.Attributes = stripICECandidates(media.Attributes)
		for index := range media.Attributes {
			switch media.Attributes[index].Key {
			case "ice-ufrag":
				media.Attributes[index].Value = ufrag
				replacedUfrag = true
			case "ice-pwd":
				media.Attributes[index].Value = password
				replacedPassword = true
			}
		}
	}
	if !replacedUfrag || !replacedPassword {
		return "", fmt.Errorf("offer has no replaceable ICE credentials")
	}
	encoded, err := description.Marshal()
	return string(encoded), err
}

func stripICECandidates(attributes []sdp.Attribute) []sdp.Attribute {
	out := make([]sdp.Attribute, 0, len(attributes))
	for _, attribute := range attributes {
		if attribute.Key == "candidate" || attribute.Key == "end-of-candidates" {
			continue
		}
		out = append(out, attribute)
	}
	return out
}

// answerFragment extracts just the ICE-relevant lines (ice-ufrag/pwd,
// per-mid candidates) out of a full SDP, for use as a trickle-ice-sdpfrag
// response/request body. Generic over any raw SDP -- whepPatch uses it to
// build the server's restart-answer fragment, and whep_test.go's grey-box
// ICE-restart test reuses it client-side to build the client's own restart
// PATCH body, for exactly the same reason (RFC 9725 fragments carry only
// ICE state, never a full re-offer/re-answer).
func answerFragment(raw string) (iceFragment, error) {
	var description sdp.SessionDescription
	if err := description.Unmarshal([]byte(raw)); err != nil {
		return iceFragment{}, err
	}
	fragment := iceFragment{Attributes: []sdp.Attribute{{Key: "ice-options", Value: "trickle ice2"}}}
	for _, attribute := range description.Attributes {
		if attribute.Key == "ice-lite" || attribute.Key == "ice-ufrag" || attribute.Key == "ice-pwd" {
			fragment.Attributes = append(fragment.Attributes, attribute)
		}
	}
	for _, media := range description.MediaDescriptions {
		mid, ok := media.Attribute("mid")
		if !ok {
			continue
		}
		part := &sdp.MediaDescription{MediaName: media.MediaName, Attributes: []sdp.Attribute{{Key: "mid", Value: mid}}}
		for _, attribute := range media.Attributes {
			switch attribute.Key {
			case "ice-ufrag", "ice-pwd", "candidate":
				part.Attributes = append(part.Attributes, attribute)
			}
		}
		part.Attributes = append(part.Attributes, sdp.Attribute{Key: "end-of-candidates"})
		fragment.Medias = append(fragment.Medias, part)
	}
	if _, _, ok := fragment.credentials(); !ok {
		return iceFragment{}, fmt.Errorf("answer has no ICE credentials")
	}
	return fragment, nil
}
