// One reading of "is this RTCPeerConnection still alive?" shared by the live
// preview (camera-live-preview.tsx, live-whep-session.ts) and the data session
// (features/media/data-session.ts).
//
// RTCPeerConnection.connectionState only arrived in Chrome 76. The 荣耀 9X runs
// Chrome 74, where the property reads `undefined` and `connectionstatechange`
// never fires -- so code that only looks at connectionState treats every
// session as dead on resume, and never notices a real ICE failure. Every
// browser this dashboard supports has iceConnectionState, so that is the
// fallback; where connectionState exists it stays the authority (it also
// folds in DTLS).

type PeerConnectionStateView = {
  readonly connectionState?: RTCPeerConnectionState | undefined;
  readonly iceConnectionState: RTCIceConnectionState;
};

type WatchablePeerConnection = PeerConnectionStateView & Pick<EventTarget, "addEventListener" | "removeEventListener">;

const FROM_ICE: Record<RTCIceConnectionState, RTCPeerConnectionState> = {
  new: "new",
  checking: "connecting",
  connected: "connected",
  completed: "connected",
  disconnected: "disconnected",
  failed: "failed",
  closed: "closed",
};

/** connectionState where the browser has it, else the aggregate state ICE implies. */
export function peerConnectionState(pc: PeerConnectionStateView): RTCPeerConnectionState {
  return pc.connectionState ?? FROM_ICE[pc.iceConnectionState] ?? "new";
}

/** Still setting up or up: new, connecting (ICE checking), connected (ICE connected/completed). */
export function isPeerConnectionAlive(pc: PeerConnectionStateView): boolean {
  const state = peerConnectionState(pc);
  return state === "new" || state === "connecting" || state === "connected";
}

/** Past recovery: failed or closed. A "disconnected" blip may still come back by itself. */
export function isPeerConnectionGone(pc: PeerConnectionStateView): boolean {
  const state = peerConnectionState(pc);
  return state === "failed" || state === "closed";
}

/**
 * Calls `onChange` with each new peerConnectionState(pc), driven by BOTH
 * connectionstatechange and iceconnectionstatechange (the only one Chrome 74
 * fires). A change seen through both events is reported once. Returns an
 * unsubscribe.
 */
export function watchPeerConnectionState(pc: WatchablePeerConnection, onChange: (state: RTCPeerConnectionState) => void): () => void {
  let last = peerConnectionState(pc);
  const check = () => {
    const next = peerConnectionState(pc);
    if (next === last) return;
    last = next;
    onChange(next);
  };
  pc.addEventListener("connectionstatechange", check);
  pc.addEventListener("iceconnectionstatechange", check);
  return () => {
    pc.removeEventListener("connectionstatechange", check);
    pc.removeEventListener("iceconnectionstatechange", check);
  };
}

/**
 * getStats() for a session that may be replaced (or closed) while the report
 * is on its way: resolves null when `isCurrent()` no longer holds by the time
 * it arrives, and null instead of rejecting when the browser refuses (a
 * closed connection) -- so an old session's numbers can never be read as the
 * new one's, and a teardown race never surfaces as an unhandled rejection.
 */
export async function fencedGetStats(pc: { getStats(): Promise<RTCStatsReport> }, isCurrent: () => boolean): Promise<RTCStatsReport | null> {
  try {
    const report = await pc.getStats();
    return isCurrent() ? report : null;
  } catch {
    return null;
  }
}
