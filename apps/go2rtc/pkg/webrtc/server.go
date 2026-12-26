package webrtc

import (
	"context"

	"github.com/AlexxIT/go2rtc/pkg/core"
	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"
)

func (c *Conn) SetOffer(offer string) (err error) {
	c.offer = offer

	sd := &sdp.SessionDescription{}
	if err = sd.Unmarshal([]byte(offer)); err != nil {
		return
	}

	// create transceivers with opposite direction
	for _, md := range sd.MediaDescriptions {
		var mid string
		var tr *webrtc.RTPTransceiver
		for _, attr := range md.Attributes {
			switch attr.Key {
			case core.DirectionSendRecv:
				tr, _ = c.pc.AddTransceiverFromTrack(NewTrack(md.MediaName.Media))
			case core.DirectionSendonly:
				tr, _ = c.pc.AddTransceiverFromKind(
					webrtc.NewRTPCodecType(md.MediaName.Media),
					webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly},
				)
			case core.DirectionRecvonly:
				tr, _ = c.pc.AddTransceiverFromTrack(
					NewTrack(md.MediaName.Media),
					webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly},
				)
			case "mid":
				mid = attr.Value
			}
		}

		if mid != "" && tr != nil {
			_ = tr.SetMid(mid)
		}
	}

	c.Medias = UnmarshalMedias(sd.MediaDescriptions)

	return
}

func (c *Conn) setAnswer() (err error) {
	// we need to process remote offer after we create transeivers
	desc := webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: c.offer}
	if err = c.pc.SetRemoteDescription(desc); err != nil {
		return err
	}

	// disable transceivers if we don't have track, make direction=inactive
	//
	// tracksMu: Senders is also written by AddTrack (consumer.go) and read
	// by OnConnectionStateChange (conn.go) from pion's own goroutines --
	// see tracksMu's doc comment (conn.go) for the full reasoning. This
	// read normally happens on the same goroutine sequence as the AddTrack
	// calls that preceded it (one HTTP request's synchronous negotiation),
	// but taking the same lock here costs nothing and keeps every access to
	// Senders in this package under one consistent discipline rather than
	// leaving this one site as a documented-safe-by-happenstance exception.
	c.tracksMu.Lock()
	senders := append([]*core.Sender(nil), c.Senders...)
	c.tracksMu.Unlock()

transeivers:
	for _, tr := range c.pc.GetTransceivers() {
		for _, sender := range senders {
			if sender.Media.ID == tr.Mid() {
				continue transeivers
			}
		}

		switch tr.Direction() {
		case webrtc.RTPTransceiverDirectionSendrecv:
			_ = tr.Sender().Stop()             // don't know if necessary
			_ = tr.SetSender(tr.Sender(), nil) // set direction to recvonly
		case webrtc.RTPTransceiverDirectionSendonly:
			_ = tr.Stop()
		}
	}

	if desc, err = c.pc.CreateAnswer(nil); err != nil {
		return err
	}
	return c.pc.SetLocalDescription(desc)
}

func (c *Conn) GetAnswer() (answer string, err error) {
	if err = c.setAnswer(); err != nil {
		return "", err
	}
	return c.pc.LocalDescription().SDP, nil
}

// GetCompleteAnswer - get SDP answer with candidates inside. incomplete is
// true when ICE gathering had not finished by GatherDeadline (see
// CompleteLocalDescription).
func (c *Conn) GetCompleteAnswer(candidates []string, filter func(*webrtc.ICECandidate) bool) (answer string, incomplete bool, err error) {
	return c.GetCompleteAnswerContext(context.Background(), candidates, filter)
}

// GetCompleteAnswerContext is GetCompleteAnswer bounded by ctx so an aborted
// HTTP request stops waiting for ICE gathering immediately.
func (c *Conn) GetCompleteAnswerContext(ctx context.Context, candidates []string, filter func(*webrtc.ICECandidate) bool) (answer string, incomplete bool, err error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err = ctx.Err(); err != nil {
		return "", false, err
	}
	if err = c.setAnswer(); err != nil {
		return "", false, err
	}
	return CompleteLocalDescriptionContext(ctx, c.pc, filter, candidates, GatherDeadline)
}
