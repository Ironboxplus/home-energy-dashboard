package webrtc

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"
)

// GatherDeadline is how long an SDP answer waits for ICE gathering to finish
// before it is sent with whatever has been gathered by then. One value for
// every answer this fork sends (WHEP create, WHEP restart, WHIP, data
// sessions); a var only so tests can shorten it.
//
// Why a deadline at all: pion has no setting that bounds a TURN allocation.
// ice v4.4.2 (gather.go gatherCandidatesRelay) calls the TURN client's
// Listen/Allocate with no ctx and no RTO, so "gathering complete" waits for
// the TURN client's own retransmit schedule (turn v5.1.0 client.go). Measured
// (2026-11-01, .88, go test): an unanswered UDP TURN server ends gathering by
// itself after about 7.8s; the DNS lookup and the TCP/TLS dials of other TURN
// transports have no bound at all. Only the STUN half has a setting
// (SettingEngine.SetSTUNGatherTimeout, 5s default). A healthy allocation takes
// a few round trips, so reaching this deadline means a TURN or STUN server is
// not answering, and an answer with the host and reflexive candidates is the
// right degraded result.
var GatherDeadline = 8 * time.Second

var errNoLocalDescription = errors.New("webrtc: no local description")

// CompleteLocalDescription returns the SDP of pc's local description, with
// every candidate the server could gather inside it. Call it after
// SetLocalDescription.
//
// It waits for ICE gathering to complete or for the deadline, whichever comes
// first, then reads LocalDescription() exactly once and answers with that:
// WHIP (RFC 9725 4.3.2) and WHEP forbid sending further server candidates
// after the answer, so the answer has to carry all of them. incomplete is
// true when the deadline came first; the caller logs it.
//
// Candidates are read from the local description pion itself maintains, not
// collected through OnICECandidate, so nothing here can race with pion's
// gatherer or leave a handler behind to replay on a later ICE restart.
// filter (nil keeps everything) drops candidate lines, and extra candidate
// lines are appended to every media section that carries ICE candidates.
func CompleteLocalDescription(
	pc *webrtc.PeerConnection, filter func(*webrtc.ICECandidate) bool, extra []string, deadline time.Duration,
) (answer string, incomplete bool, err error) {
	return CompleteLocalDescriptionContext(context.Background(), pc, filter, extra, deadline)
}

// CompleteLocalDescriptionContext behaves like CompleteLocalDescription but
// aborts waiting for ICE gathering as soon as ctx is cancelled.
func CompleteLocalDescriptionContext(
	ctx context.Context, pc *webrtc.PeerConnection, filter func(*webrtc.ICECandidate) bool, extra []string, deadline time.Duration,
) (answer string, incomplete bool, err error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err = ctx.Err(); err != nil {
		return "", false, err
	}

	gathered := webrtc.GatheringCompletePromise(pc)
	timer := time.NewTimer(deadline)
	defer timer.Stop()

	select {
	case <-ctx.Done():
		return "", false, ctx.Err()
	case <-gathered:
	case <-timer.C:
		incomplete = true
	}

	local := pc.LocalDescription()
	if local == nil {
		return "", incomplete, errNoLocalDescription
	}

	sd := &sdp.SessionDescription{}
	if err = sd.Unmarshal([]byte(local.SDP)); err != nil {
		return "", incomplete, err
	}

	for _, md := range sd.MediaDescriptions {
		kept := md.Attributes[:0:0]
		for _, attr := range md.Attributes {
			if attr.Key == "candidate" && filter != nil && !filter(parseCandidate(attr.Value)) {
				continue
			}
			kept = append(kept, attr)
		}
		md.Attributes = kept
	}
	// extra candidates (the configured static addresses) go where the old
	// implementation put them, on the first media section; BUNDLE shares the
	// transport.
	if len(sd.MediaDescriptions) > 0 {
		for _, candidate := range extra {
			sd.MediaDescriptions[0].WithPropertyAttribute(candidate)
		}
	}

	b, err := sd.Marshal()
	if err != nil {
		return "", incomplete, err
	}
	return string(b), incomplete, nil
}

// parseCandidate turns one "a=candidate:" attribute value into the
// *webrtc.ICECandidate fields a filter looks at (address, protocol, type).
// An unparsable line yields nil, which every filter treats as "drop".
func parseCandidate(value string) *webrtc.ICECandidate {
	c, err := ice.UnmarshalCandidate(strings.TrimPrefix(value, "candidate:"))
	if err != nil {
		return nil
	}
	protocol, err := webrtc.NewICEProtocol(c.NetworkType().NetworkShort())
	if err != nil {
		return nil
	}
	typ, err := webrtc.NewICECandidateType(c.Type().String())
	if err != nil {
		return nil
	}
	return &webrtc.ICECandidate{Address: c.Address(), Port: uint16(c.Port()), Protocol: protocol, Typ: typ}
}
