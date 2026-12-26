// Page-injected go2rtc WHEP client for the §9.2 acceptance harness
// (PLAN_CAMERA.md §9.2; its Node-side runner, accept-9-2.mjs, has been removed).
//
// Redesigned 2026-09-08 (PLAN_CAMERA.md §7.3 rewrite, c078f6b): camera
// signaling no longer goes browser-direct-to-go2rtc -- it goes through the
// dashboard's own server, which proxies to .11 over the overlay (matching
// apps/dashboard/src/features/opera/player/peer-session.ts's existing
// pattern), using go2rtc's native WHEP endpoint
// (references/go2rtc/internal/webrtc/server.go's outputWebRTC,
// `POST /api/webrtc?src=cam158` with Content-Type: application/sdp) instead
// of the WS `/api/ws` trickle-ICE protocol this file used to reimplement.
// WHEP is non-trickle: the offer must already have ALL local candidates
// gathered before it's sent, and the answer comes back as one complete SDP
// with all of go2rtc's candidates embedded in it (no separate
// candidate-exchange step).
//
// This file only owns the browser-side half: creating the
// RTCPeerConnection, gathering a complete offer, and applying an answer
// once one is available. It does NOT do the HTTP POST itself -- that
// happens in Node (deploy/camera-accept/whep-post.mjs), simulating the
// dashboard server's future role, and is the only part of this exchange
// that would actually cross the overlay in production. Keeping media
// negotiation (SDP, ICE, DTLS, decode, getStats) in a real browser and
// moving only the signaling HTTP call to Node is deliberate: it tests the
// real media pipeline without depending on a browser-facing CORS/Origin
// mechanism that no longer exists (go2rtc's api.origin is back to its
// unset default -- see go2rtc.yaml.example).
//
// Exposes:
//   window.go2rtcCreateOffer(opts) -> Promise<string> (complete offer SDP,
//     all candidates gathered, ready to POST as-is to /api/webrtc)
//   window.go2rtcApplyAnswer(answerSdp) -> Promise<void> (sets remote
//     description; resolves once connectionState reaches "connected")
//   window.go2rtcClose()
// After go2rtcApplyAnswer resolves, window.__go2rtc holds {pc} for the
// Node-side driver to interrogate via page.evaluate() (getStats etc).
window.go2rtcCreateOffer = function go2rtcCreateOffer(opts) {
  opts = opts || {};
  const pc = new RTCPeerConnection({ iceServers: [] });
  pc.addTransceiver("video", { direction: "recvonly" });

  window.__go2rtc = { pc, diagnostics: { connection: "new", error: null } };

  return new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error("ICE gathering timed out, state=" + pc.iceGatheringState)); }
    }, opts.timeoutMs || 10000);

    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete" && !settled) {
        settled = true;
        clearTimeout(timeout);
        let offer = pc.localDescription.sdp;
        if (opts.forceH264Only && window.stripH265FromSdp) {
          offer = window.stripH265FromSdp(offer);
        }
        if (opts.sdpMunge && window[opts.sdpMunge]) {
          const munged = window[opts.sdpMunge](offer);
          if (munged == null) {
            reject(new Error(`sdpMunge ${opts.sdpMunge} returned null (no matching payload types in the real offer)`));
            return;
          }
          offer = munged;
        }
        resolve(offer);
      }
    });

    pc.createOffer()
      .then((offer) => pc.setLocalDescription(offer))
      .catch((err) => {
        if (!settled) { settled = true; clearTimeout(timeout); reject(err); }
      });
  });
};

window.go2rtcApplyAnswer = function go2rtcApplyAnswer(answerSdp, opts) {
  opts = opts || {};
  const handle = window.__go2rtc;
  const pc = handle.pc;
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) { settled = true; reject(new Error("connect timed out, connectionState=" + pc.connectionState)); }
    }, opts.timeoutMs || 10000);

    pc.addEventListener("connectionstatechange", () => {
      handle.diagnostics.connection = pc.connectionState;
      if (pc.connectionState === "connected" && !settled) {
        settled = true;
        clearTimeout(timeout);
        resolve();
      }
      if (pc.connectionState === "failed" && !settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error("connection failed"));
      }
    });

    pc.setRemoteDescription({ type: "answer", sdp: answerSdp }).catch((err) => {
      if (!settled) { settled = true; clearTimeout(timeout); reject(err); }
    });
  });
};

window.go2rtcClose = function go2rtcClose() {
  const handle = window.__go2rtc;
  if (!handle) return;
  handle.pc.getReceivers().forEach((r) => { try { r.track && r.track.stop(); } catch {} });
  handle.pc.close();
};
