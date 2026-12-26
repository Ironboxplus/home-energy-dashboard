package datasession

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"time"

	"github.com/AlexxIT/go2rtc/internal/ondemand"
	"github.com/AlexxIT/go2rtc/pkg/opra"
	pion "github.com/pion/webrtc/v4"
)

const (
	chunkBytes    = 24 << 10
	highWater     = 4 << 20
	lowWater      = 1 << 20
	initialCredit = 10_000 // media ms the browser may run ahead before its first CREDIT
)

// session serves one browser over three channels: opra-control (JSON),
// opra-media (stream segment frames) and opra-image (IMAGE answers). At most
// one stream runs at a time; PLAY replaces it.
type session struct {
	control, media, image *pion.DataChannel
	catalog               *Catalog

	mu     sync.Mutex
	closed bool
	stream *stream

	cmdMu    sync.Mutex
	cmdQueue []opra.Control
	cmdWake  chan struct{}
	cmdDone  chan struct{}

	changed         chan struct{} // closed and replaced whenever the media channel drains
	changedMu       sync.Mutex
	imageChanged    chan struct{} // closed and replaced whenever the image channel drains
	imageChangedMu  sync.Mutex
	done            chan struct{}
	imageSlots      chan struct{}
	imagePending    atomic.Int32
	maxImagePending int32
	helloOnce       sync.Once
	closeOnce       sync.Once
	onCloseMu       sync.Mutex
	onClose         func()
	onCloseOnce     sync.Once
}

type stream struct {
	id     uint32
	cancel context.CancelFunc
	credit *ondemand.Credit
	done   chan struct{}
}

func newSession(control, media, image *pion.DataChannel, catalog *Catalog, imageConcurrency int) *session {
	if imageConcurrency < 1 {
		imageConcurrency = 1
	}
	s := &session{
		control: control, media: media, image: image, catalog: catalog,
		cmdWake: make(chan struct{}, 1), cmdDone: make(chan struct{}),
		changed: make(chan struct{}), imageChanged: make(chan struct{}),
		done: make(chan struct{}), imageSlots: make(chan struct{}, imageConcurrency),
		maxImagePending: int32(max(16, imageConcurrency*4)),
	}
	go s.cmdLoop()
	media.SetBufferedAmountLowThreshold(lowWater)
	media.OnBufferedAmountLow(func() {
		s.changedMu.Lock()
		close(s.changed)
		s.changed = make(chan struct{})
		s.changedMu.Unlock()
	})
	image.SetBufferedAmountLowThreshold(lowWater)
	image.OnBufferedAmountLow(func() {
		s.imageChangedMu.Lock()
		close(s.imageChanged)
		s.imageChanged = make(chan struct{})
		s.imageChangedMu.Unlock()
	})
	return s
}

func (s *session) setOnClose(fn func()) {
	s.onCloseMu.Lock()
	s.onClose = fn
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	s.onCloseMu.Unlock()
	if closed && fn != nil {
		s.onCloseOnce.Do(fn)
	}
}

func (s *session) notifyClosed() {
	s.onCloseMu.Lock()
	fn := s.onClose
	s.onCloseMu.Unlock()
	if fn != nil {
		s.onCloseOnce.Do(fn)
	}
}

// closeWith ends the session when any of its channels goes away, so a closed
// page frees its GPU slot at once instead of when the PeerConnection times out.
func (s *session) closeWith(channels ...*pion.DataChannel) {
	for _, c := range channels {
		ch := c
		ch.OnClose(func() {
			log.Debug().Str("channel", ch.Label()).Msg("[datasession] channel closed")
			go s.close()
		})
		if ch.ReadyState() == pion.DataChannelStateClosed {
			go s.close()
		}
	}
}

// interrupt stops the stream of a connection that has gone quiet (a killed
// app sends no close), freeing its GPU slot and files. The session stays; the
// owner closes it when the PeerConnection fails.
func (s *session) interrupt() {
	s.mu.Lock()
	st := s.stream
	s.mu.Unlock()
	if st == nil {
		return
	}
	st.cancel()
	<-st.done
	s.sendError("io", "connection interrupted", st.id)
}

func (s *session) sendHello() {
	s.helloOnce.Do(func() {
		s.sendControl(opra.Control{V: opra.Version, Type: opra.Hello, Entries: s.catalog.Entries()})
	})
}

func (s *session) handle(data []byte, isString bool) {
	if !isString {
		s.sendError("bad-request", "control messages must be JSON text", 0)
		return
	}
	c, err := opra.ParseControl(data)
	if err != nil {
		log.Warn().Err(err).Int("bytes", len(data)).Msg("[datasession] control message refused")
		s.sendError("bad-request", "invalid control message", 0)
		return
	}
	switch c.Type {
	case opra.Play:
		// Cancel any currently active stream immediately (non-blocking) so the
		// serialized command goroutine does not block pion's OnMessage thread.
		s.mu.Lock()
		if st := s.stream; st != nil {
			st.cancel()
		}
		s.mu.Unlock()
		s.enqueueCmd(c)
	case opra.Credit:
		s.enqueueCmd(c)
	case opra.Stop:
		s.mu.Lock()
		if st := s.stream; st != nil && st.id == c.StreamID {
			st.cancel()
		}
		s.mu.Unlock()
		s.enqueueCmd(c)
	case opra.Ping:
		s.sendControl(opra.Control{V: opra.Version, Type: opra.Pong})
	case opra.Close:
		go s.close()
	case opra.Image:
		if s.imagePending.Add(1) > s.maxImagePending {
			s.imagePending.Add(-1)
			s.sendError("busy", "too many pending image requests", c.RequestID)
			return
		}
		go func() {
			defer s.imagePending.Add(-1)
			s.serveImage(c)
		}()
	}
}

func (s *session) enqueueCmd(c opra.Control) {
	s.cmdMu.Lock()
	s.cmdQueue = append(s.cmdQueue, c)
	s.cmdMu.Unlock()
	select {
	case s.cmdWake <- struct{}{}:
	default:
	}
}

func (s *session) dequeueCmd() (opra.Control, bool) {
	s.cmdMu.Lock()
	defer s.cmdMu.Unlock()
	if len(s.cmdQueue) == 0 {
		return opra.Control{}, false
	}
	c := s.cmdQueue[0]
	s.cmdQueue[0] = opra.Control{}
	s.cmdQueue = s.cmdQueue[1:]
	if len(s.cmdQueue) == 0 {
		s.cmdQueue = nil
	}
	return c, true
}

func (s *session) hasQueuedReplacement(streamID uint32) bool {
	s.cmdMu.Lock()
	defer s.cmdMu.Unlock()
	for _, queued := range s.cmdQueue {
		if queued.Type == opra.Play {
			return true
		}
		if queued.Type == opra.Stop && queued.StreamID == streamID {
			return true
		}
	}
	return false
}

func (s *session) cmdLoop() {
	defer close(s.cmdDone)
	for {
		c, ok := s.dequeueCmd()
		if !ok {
			select {
			case <-s.done:
				return
			case <-s.cmdWake:
				continue
			}
		}
		select {
		case <-s.done:
			return
		default:
		}
		switch c.Type {
		case opra.Play:
			s.play(c)
		case opra.Credit:
			s.mu.Lock()
			if st := s.stream; st != nil && st.id == c.StreamID {
				st.credit.Grant(c.UntilMs)
			}
			s.mu.Unlock()
		case opra.Stop:
			s.mu.Lock()
			if st := s.stream; st != nil && st.id == c.StreamID {
				st.cancel()
			}
			s.mu.Unlock()
		}
	}
}

func (s *session) play(c opra.Control) {
	key := c.Items[0].Key
	var items []ondemand.Item
	var err error
	if c.Follow {
		items, err = s.catalog.Following(key)
	} else {
		var item ondemand.Item
		item, err = s.catalog.Item(key)
		items = []ondemand.Item{item}
	}
	if err != nil {
		log.Info().Uint32("stream", c.StreamID).Str("key", key).Msg("[datasession] PLAY refused: not in scope")
		s.sendError("not_found", "unknown recording", c.StreamID)
		return
	}
	log.Info().Uint32("stream", c.StreamID).Str("key", key).Int64("start_ms", c.StartMs).Str("variant", c.Variant).Int("speed", c.Speed).Int("items", len(items)).Msg("[datasession] PLAY")
	// The old pipeline must be gone (GPU slot, files) before the new one starts.
	s.mu.Lock()
	old := s.stream
	s.mu.Unlock()
	if old != nil {
		old.cancel()
		<-old.done
	}
	// If another PLAY (or STOP for this stream) already arrived while waiting
	// for the old stream to wind down, skip launching this superseded stream.
	if s.hasQueuedReplacement(c.StreamID) {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	st := &stream{id: c.StreamID, cancel: cancel, credit: ondemand.NewCredit(initialCredit), done: make(chan struct{})}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		cancel()
		return
	}
	s.stream = st
	s.mu.Unlock()

	req := ondemand.Request{Items: items, StartMs: c.StartMs, H264: c.Variant == opra.VariantH264, Speed: c.Speed, Credit: st.credit}
	go func() {
		defer close(st.done)
		defer cancel()
		started := time.Now()
		sink := &streamSink{s: s, ctx: ctx, id: st.id, started: started}
		err := ondemand.Run(ctx, req, sink)
		switch {
		case ctx.Err() != nil:
			log.Info().Uint32("stream", st.id).Uint32("segments", sink.segments).Dur("after", time.Since(started)).Msg("[datasession] stream stopped")
		case err == nil:
			log.Info().Uint32("stream", st.id).Uint32("segments", sink.segments).Dur("after", time.Since(started)).Msg("[datasession] stream sent")
			_ = s.sendMap(map[string]any{"v": opra.Version, "type": "SEND", "streamId": st.id, "segments": sink.segments})
		default:
			code, message := "io", "stream failed"
			switch {
			case errors.Is(err, ondemand.ErrNotFound):
				code, message = "not_found", "recording not found"
			case errors.Is(err, ondemand.ErrBusy):
				code, message = "busy", "all GPU transcodes are in use"
				log.Warn().Str("held_by", ondemand.Holders()).Msg("[datasession] PLAY turned away, GPU slots held")
			case errors.Is(err, ondemand.ErrUnsupported):
				code, message = "unsupported", err.Error()
			default:
				log.Warn().Err(err).Msg("[datasession] stream failed")
			}
			log.Info().Uint32("stream", st.id).Str("code", code).Dur("after", time.Since(started)).Msg("[datasession] stream ended with an error")
			s.sendError(code, message, st.id)
		}
	}()
}

// streamSink writes one stream's messages and frames to the browser.
type streamSink struct {
	s        *session
	ctx      context.Context
	id       uint32
	segments uint32
	started  time.Time
}

func (k *streamSink) Init(mime string, init []byte) error {
	if err := k.s.sendMap(map[string]any{"v": opra.Version, "type": "SINIT", "streamId": k.id, "mime": mime}); err != nil {
		return err
	}
	return k.frames(0, init)
}

func (k *streamSink) Part(index int, key string, mediaStartMs, sourceStartMs int64) error {
	return k.s.sendMap(map[string]any{"v": opra.Version, "type": "SPART", "streamId": k.id, "index": index, "key": key, "mediaStartMs": mediaStartMs, "sourceStartMs": sourceStartMs})
}

func (k *streamSink) Segment(data []byte) error {
	k.segments++
	if k.segments == 1 {
		log.Info().Uint32("stream", k.id).Dur("after", time.Since(k.started)).Msg("[datasession] first segment")
	}
	return k.frames(k.segments, data)
}

func (k *streamSink) frames(index uint32, data []byte) error {
	total := uint32(len(data))
	for off := uint32(0); off < total; {
		n := min(total-off, chunkBytes)
		var flags uint16
		if off == 0 {
			flags |= opra.FlagFirst
		}
		if off+n == total {
			flags |= opra.FlagLast
		}
		frame, err := opra.EncodeFrame(opra.Header{Version: opra.Version, Type: opra.Stream, Flags: flags, RequestID: k.id, AbsoluteOffset: uint64(index), TotalLength: total, ChunkOffset: off}, data[off:off+n])
		if err != nil {
			return err
		}
		if err := k.s.waitWritable(k.ctx); err != nil {
			return err
		}
		if err := k.s.media.Send(frame); err != nil {
			return err
		}
		off += n
	}
	return nil
}

// waitWritable holds back while the media channel has more than highWater queued.
func (s *session) waitWritable(ctx context.Context) error {
	for {
		s.changedMu.Lock()
		changed := s.changed
		s.changedMu.Unlock()
		if s.media.BufferedAmount() < highWater {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-s.done:
			return errors.New("session closed")
		case <-changed:
		}
	}
}

// waitImageWritable holds back while the image channel has more than highWater queued.
func (s *session) waitImageWritable() error {
	for {
		s.imageChangedMu.Lock()
		changed := s.imageChanged
		s.imageChangedMu.Unlock()
		if s.image.BufferedAmount() < highWater {
			return nil
		}
		select {
		case <-s.done:
			return errors.New("session closed")
		case <-changed:
		}
	}
}

func (s *session) serveImage(c opra.Control) {
	select {
	case s.imageSlots <- struct{}{}:
	case <-s.done:
		return
	}
	defer func() { <-s.imageSlots }()

	data, err := s.catalog.Image(c.Key, opra.ClampImageWidth(c.Width))
	if err != nil {
		code := "io"
		if errors.Is(err, errNotFound) {
			code = "not_found"
		}
		s.sendError(code, "cannot produce image", c.RequestID)
		return
	}
	s.sendImage(c.RequestID, data)
}

func (s *session) sendImage(requestID uint32, data []byte) {
	if uint64(len(data)) > uint64(opra.MaxRead) {
		s.sendError("io", "image too large", requestID)
		return
	}
	total := uint32(len(data))
	if total == 0 {
		// A zero-length DATA frame is invalid, so an empty image is only an End.
		frame, err := opra.EncodeFrame(opra.Header{Version: opra.Version, Type: opra.End, Flags: opra.FlagFirst | opra.FlagLast, RequestID: requestID, TotalLength: 1, ChunkOffset: 1}, nil)
		if err != nil {
			s.sendError("io", "failed to encode image", requestID)
			return
		}
		if err := s.waitImageWritable(); err != nil {
			s.sendError("io", "failed to send image", requestID)
			return
		}
		if err := s.image.Send(frame); err != nil {
			s.sendError("io", "failed to send image", requestID)
		}
		return
	}
	for off := uint32(0); off < total; {
		n := min(total-off, chunkBytes)
		var flags uint16
		if off == 0 {
			flags |= opra.FlagFirst
		}
		if off+n == total {
			flags |= opra.FlagLast
		}
		frame, err := opra.EncodeFrame(opra.Header{Version: opra.Version, Type: opra.Data, Flags: flags, RequestID: requestID, AbsoluteOffset: uint64(off), TotalLength: total, ChunkOffset: off}, data[off:off+n])
		if err != nil {
			s.sendError("io", "failed to encode image", requestID)
			return
		}
		if err := s.waitImageWritable(); err != nil {
			s.sendError("io", "failed to send image", requestID)
			return
		}
		if err := s.image.Send(frame); err != nil {
			s.sendError("io", "failed to send image", requestID)
			return
		}
		off += n
	}
	frame, err := opra.EncodeFrame(opra.Header{Version: opra.Version, Type: opra.End, Flags: opra.FlagLast, RequestID: requestID, AbsoluteOffset: uint64(total), TotalLength: total, ChunkOffset: total}, nil)
	if err != nil {
		s.sendError("io", "failed to encode image", requestID)
		return
	}
	if err := s.waitImageWritable(); err != nil {
		s.sendError("io", "failed to send image", requestID)
		return
	}
	if err := s.image.Send(frame); err != nil {
		s.sendError("io", "failed to send image", requestID)
	}
}

func (s *session) sendError(code, message string, requestID uint32) {
	s.sendControl(opra.Control{V: opra.Version, Type: opra.Error, Code: code, Message: message, RequestID: requestID})
}

func (s *session) sendControl(c opra.Control) {
	if payload, err := c.Encode(); err == nil {
		_ = s.control.SendText(string(payload))
	}
}

// sendMap is for the stream messages whose fields may legitimately be zero.
func (s *session) sendMap(m map[string]any) error {
	payload, err := json.Marshal(m)
	if err != nil {
		return err
	}
	return s.control.SendText(string(payload))
}

func (s *session) close() {
	s.closeOnce.Do(func() {
		t := time.Now()
		s.mu.Lock()
		s.closed = true
		st := s.stream
		s.mu.Unlock()
		if st != nil {
			st.cancel()
		}
		close(s.done)
		<-s.cmdDone
		s.mu.Lock()
		st = s.stream
		s.mu.Unlock()
		if st != nil {
			st.cancel()
			<-st.done // the GPU slot is free when close returns
			log.Debug().Uint32("stream", st.id).Dur("stopped_in", time.Since(t)).Msg("[datasession] session closed")
		}
	})
	s.notifyClosed()
}
