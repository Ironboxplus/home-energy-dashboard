package streams

import (
	"context"
	"errors"
	"strings"

	"github.com/AlexxIT/go2rtc/pkg/core"
)

func (s *Stream) AddConsumer(cons core.Consumer) error {
	return s.AddConsumerContext(context.Background(), cons)
}

func (s *Stream) AddConsumerContext(ctx context.Context, cons core.Consumer) (err error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err = ctx.Err(); err != nil {
		return err
	}

	// support for multiple simultaneous pending from different consumers
	consN := s.pending.Add(1) - 1

	var prodErrors = make([]error, len(s.producers))
	var prodMedias []*core.Media
	var prodStarts []*Producer

	type dialResult struct {
		done chan struct{}
		err  error
	}
	preDials := make([]*dialResult, len(s.producers))

	startDial := func(prod *Producer) *dialResult {
		res := &dialResult{done: make(chan struct{})}
		s.pending.Add(1)
		go func() {
			defer func() {
				if s.pending.Add(-1) == 0 {
					s.stopProducers()
				}
			}()
			res.err = prod.Dial()
			close(res.done)
		}()
		return res
	}

	finishCancelled := func(cancelErr error) error {
		if len(prodStarts) > 0 {
			_ = cons.Stop()
		}
		if s.pending.Add(-1) == 0 {
			s.stopProducers()
		}
		return cancelErr
	}

	// Step 1. Get consumer medias
	consMedias := cons.GetMedias()

	// Concurrent cold-start pre-dial for split video+audio streams (e.g. an
	// nvenc: / #media=video producer paired with an independent audio producer
	// like cam158_audio / audiotranscode:). Avoids serializing two slow cold
	// starts inside one WHEP POST, while never pre-dialing fallback video
	// transcoders on ordinary multi-producer fallback streams.
	if len(s.producers) > 1 && consumerWantsMultipleKinds(consMedias) && isVideoOnlySource(s.producers[0].url) {
		info, hasInfo := cons.(core.Info)
		if !hasInfo || s.producers[0].url != info.GetSource() {
			preDials[0] = startDial(s.producers[0])
		}
		for prodN := 1; prodN < len(s.producers); prodN++ {
			prod := s.producers[prodN]
			if hasInfo && prod.url == info.GetSource() {
				continue
			}
			if isAudioOrAuxSource(prod.url) {
				preDials[prodN] = startDial(prod)
			}
		}
	}

	for _, consMedia := range consMedias {
		if err = ctx.Err(); err != nil {
			return finishCancelled(err)
		}
		log.Trace().Msgf("[streams] check cons=%d media=%s", consN, consMedia)

	producers:
		for prodN, prod := range s.producers {
			if err = ctx.Err(); err != nil {
				return finishCancelled(err)
			}
			// check for loop request, ex. `camera1: ffmpeg:camera1`
			if info, ok := cons.(core.Info); ok && prod.url == info.GetSource() {
				log.Trace().Msgf("[streams] skip cons=%d prod=%d", consN, prodN)
				continue
			}

			if prodErrors[prodN] != nil {
				log.Trace().Msgf("[streams] skip cons=%d prod=%d", consN, prodN)
				continue
			}

			res := preDials[prodN]
			if res == nil {
				res = startDial(prod)
				preDials[prodN] = res
			}
			select {
			case <-res.done:
				err = res.err
			case <-ctx.Done():
				return finishCancelled(ctx.Err())
			}
			if err != nil {
				log.Trace().Err(err).Msgf("[streams] dial cons=%d prod=%d", consN, prodN)
				prodErrors[prodN] = err
				continue
			}

			// Step 2. Get producer medias (not tracks yet)
			for _, prodMedia := range prod.GetMedias() {
				log.Trace().Msgf("[streams] check cons=%d prod=%d media=%s", consN, prodN, prodMedia)
				prodMedias = append(prodMedias, prodMedia)

				// Step 3. Match consumer/producer codecs list
				prodCodec, consCodec := prodMedia.MatchMedia(consMedia)
				if prodCodec == nil {
					continue
				}

				var track *core.Receiver

				switch prodMedia.Direction {
				case core.DirectionRecvonly:
					log.Trace().Msgf("[streams] match cons=%d <= prod=%d", consN, prodN)

					// Step 4. Get recvonly track from producer
					if track, err = prod.GetTrack(prodMedia, prodCodec); err != nil {
						log.Info().Err(err).Msg("[streams] can't get track")
						prodErrors[prodN] = err
						continue
					}
					// Step 5. Add track to consumer
					if err = cons.AddTrack(consMedia, consCodec, track); err != nil {
						log.Info().Err(err).Msg("[streams] can't add track")
						continue
					}

				case core.DirectionSendonly:
					log.Trace().Msgf("[streams] match cons=%d => prod=%d", consN, prodN)

					// Step 4. Get recvonly track from consumer (backchannel)
					if track, err = cons.(core.Producer).GetTrack(consMedia, consCodec); err != nil {
						log.Info().Err(err).Msg("[streams] can't get track")
						continue
					}
					// Step 5. Add track to producer
					if err = prod.AddTrack(prodMedia, prodCodec, track); err != nil {
						log.Info().Err(err).Msg("[streams] can't add track")
						prodErrors[prodN] = err
						continue
					}
				}

				prodStarts = append(prodStarts, prod)

				if !consMedia.MatchAll() {
					break producers
				}
			}
		}
	}

	if err = ctx.Err(); err != nil {
		return finishCancelled(err)
	}

	// stop producers if they don't have readers
	if s.pending.Add(-1) == 0 {
		s.stopProducers()
	}

	if len(prodStarts) == 0 {
		return formatError(consMedias, prodMedias, prodErrors)
	}

	s.mu.Lock()
	s.consumers = append(s.consumers, cons)
	s.mu.Unlock()

	// there may be duplicates, but that's not a problem
	for _, prod := range prodStarts {
		prod.start()
	}

	return nil
}

func consumerWantsMultipleKinds(medias []*core.Media) bool {
	var firstKind string
	for _, m := range medias {
		if m.Kind == "" {
			continue
		}
		if firstKind == "" {
			firstKind = m.Kind
		} else if m.Kind != firstKind {
			return true
		}
	}
	return false
}

func isVideoOnlySource(rawURL string) bool {
	lower := strings.ToLower(rawURL)
	if isAudioOrAuxSource(rawURL) {
		return false
	}
	return strings.HasPrefix(lower, "nvenc:") ||
		strings.Contains(lower, "#media=video") ||
		strings.Contains(lower, "?video=") ||
		strings.Contains(lower, "&video=")
}

func isAudioOrAuxSource(rawURL string) bool {
	lower := strings.ToLower(rawURL)
	return strings.HasPrefix(lower, "audiotranscode:") ||
		strings.Contains(lower, "#media=audio") ||
		strings.Contains(lower, "?audio=") ||
		strings.Contains(lower, "&audio=") ||
		strings.Contains(lower, "_audio") ||
		strings.HasSuffix(lower, "/audio")
}

func formatError(consMedias, prodMedias []*core.Media, prodErrors []error) error {
	// 1. Return errors if any not nil
	var text string

	for _, err := range prodErrors {
		if err != nil {
			text = appendString(text, err.Error())
		}
	}

	if len(text) != 0 {
		return errors.New("streams: " + text)
	}

	// 2. Return "codecs not matched"
	if prodMedias != nil {
		var prod, cons string

		for _, media := range prodMedias {
			if media.Direction == core.DirectionRecvonly {
				for _, codec := range media.Codecs {
					prod = appendString(prod, media.Kind+":"+codec.PrintName())
				}
			}
		}

		for _, media := range consMedias {
			if media.Direction == core.DirectionSendonly {
				for _, codec := range media.Codecs {
					cons = appendString(cons, media.Kind+":"+codec.PrintName())
				}
			}
		}

		return errors.New("streams: codecs not matched: " + prod + " => " + cons)
	}

	// 3. Return unknown error
	return errors.New("streams: unknown error")
}

func appendString(s, elem string) string {
	if strings.Contains(s, elem) {
		return s
	}
	if len(s) == 0 {
		return elem
	}
	return s + ", " + elem
}
