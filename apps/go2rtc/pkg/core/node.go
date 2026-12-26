package core

import (
	"sync"

	"github.com/pion/rtp"
)

//type Packet struct {
//	Payload     []byte
//	Timestamp   uint32 // PTS if DTS == 0 else DTS
//	Composition uint32 // CTS = PTS-DTS (for support B-frames)
//	Sequence    uint16
//}

type Packet = rtp.Packet

// HandlerFunc - process input packets (just like http.HandlerFunc)
type HandlerFunc func(packet *Packet)

// Filter - a decorator for any HandlerFunc
type Filter func(handler HandlerFunc) HandlerFunc

// Node - Receiver or Sender or Filter (transform)
type Node struct {
	Codec  *Codec
	Input  HandlerFunc
	Output HandlerFunc

	id uint32
	// childs and parent: AppendChild/RemoveChild always took mu around their
	// own writes to childs, but every reader bypassed it -- Receiver.Input's
	// packet fan-out (track.go), Receiver.Senders() and Receiver.MarshalJSON
	// (track.go) all ranged/read childs directly, and Close below read
	// parent and parent.childs the same unguarded way. A new child can
	// become visible to a concurrent Input call (via AppendChild's locked
	// append) before that child's own fields -- including its own mu --
	// have finished being written by NewReceiver/NewSender (track.go), so
	// this was not just a race-detector nicety: -race caught it corrupting
	// a Sender's own mu (PLAN_GO2RTC.md WP5, TestWHEP_ViewerPLI_ReachesControlLoop)
	// and, separately, a real multi-minute hang under -race
	// (TestWHEP_ICERestart_SameTrackKeepsFlowing), consistent with a torn
	// read of that Mutex's internal state. parent has the same shape:
	// AppendChild/MoveNode wrote it outside any lock. Every access to
	// either field now goes through mu -- the same field that already
	// guarded childs' writes, not a new lock -- either directly or via
	// childsSnapshot below for callers that need to range without holding
	// mu across a call into another Node's own locking (Input/Close).
	childs []*Node
	parent *Node

	mu sync.Mutex
}

func (n *Node) WithParent(parent *Node) *Node {
	parent.AppendChild(n)
	return n
}

// childsSnapshot returns a copy of n.childs safe to range over without
// holding n.mu -- see this field's own note below for why every read needs
// this, not just the writes AppendChild/RemoveChild already lock.
func (n *Node) childsSnapshot() []*Node {
	n.mu.Lock()
	defer n.mu.Unlock()
	return append([]*Node(nil), n.childs...)
}

func (n *Node) AppendChild(child *Node) {
	n.mu.Lock()
	n.childs = append(n.childs, child)
	n.mu.Unlock()

	child.mu.Lock()
	child.parent = n
	child.mu.Unlock()
}

func (n *Node) RemoveChild(child *Node) {
	n.mu.Lock()
	for i, ch := range n.childs {
		if ch == child {
			n.childs = append(n.childs[:i], n.childs[i+1:]...)
			break
		}
	}
	n.mu.Unlock()
}

func (n *Node) Close() {
	n.mu.Lock()
	parent := n.parent
	n.mu.Unlock()

	if parent != nil {
		parent.RemoveChild(n)

		parent.mu.Lock()
		empty := len(parent.childs) == 0
		parent.mu.Unlock()
		if empty {
			parent.Close()
		}
	} else {
		for _, child := range n.childsSnapshot() {
			child.Close()
		}
	}
}

func MoveNode(dst, src *Node) {
	src.mu.Lock()
	childs := src.childs
	src.childs = nil
	src.mu.Unlock()

	dst.mu.Lock()
	dst.childs = childs
	dst.mu.Unlock()

	for _, child := range childs {
		child.mu.Lock()
		child.parent = dst
		child.mu.Unlock()
	}
}
