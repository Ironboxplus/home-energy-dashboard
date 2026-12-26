// Node-side signaling helper for the §9.2/§9.3 acceptance harness.
//
// PLAN_CAMERA.md §7.3 (rewritten 2026-09-08, c078f6b): camera signaling
// goes browser -> dashboard's own server -> .11 over the overlay, not
// browser-direct. This module plays the dashboard server's role in the
// test harness: it's the one place that actually POSTs/DELETEs against
// go2rtc's native WHEP endpoint (/api/webrtc?src=...) and camd's WHEP
// endpoint. Both deploy/camera-go2rtc/tests/browser/go2rtc-client.js and
// deploy/camd/tests/browser/camd-client.js only gather the offer and apply
// the answer inside the real browser; every actual network request for
// signaling goes through the functions below.
//
// Every one of those requests goes through signalingHeaders() so #9's auth
// (PLAN_CAMERA.md: same-origin signaling + device remote approval) becomes
// a one-line change here, plus a free negative test (drop the header,
// rerun, expect 401/403).
export function signalingHeaders() {
  // Placeholder for task #9: today this returns {} (no credential at all).
  return {};
}

// go2rtc's native WHEP endpoint (references/go2rtc/internal/webrtc/server.go
// outputWebRTC): POST a complete (non-trickle) offer SDP with
// Content-Type: application/sdp, get back a complete answer SDP with all of
// go2rtc's own ICE candidates already embedded (no separate candidate
// exchange -- see that file's switch on mediaType, MimeSDP case). No
// session id / Location header for this src= (consumer) path -- that only
// exists for the dst= (WHIP publisher) path, which this harness never uses.
export async function postGo2rtcWhep(apiBase, streamName, offerSdp, opts = {}) {
  const url = `${apiBase}/api/webrtc?src=${encodeURIComponent(streamName)}`;
  const headers = { "Content-Type": "application/sdp", ...signalingHeaders(), ...(opts.extraHeaders || {}) };
  const res = await fetch(url, { method: "POST", headers, body: offerSdp });
  const bodyText = await res.text();
  return { ok: res.ok, status: res.status, answerSdp: bodyText, url };
}

// camd's WHEP endpoint (apps/camd/internal/whep/server.go): POST with the
// session/generation fencing headers camd-whep-session.ts sends, capturing
// Location (resource URL for DELETE) and ETag (for If-Match on DELETE) --
// same shape camd-client.js used to do from the browser.
export async function postCamdWhep(whepUrl, offerSdp, opts = {}) {
  const sessionId = opts.sessionId || `whep-post-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const headers = {
    "Content-Type": "application/sdp",
    "X-Camd-Session-ID": sessionId,
    "X-Camd-Peer-Generation": "1",
    ...signalingHeaders(),
    ...(opts.extraHeaders || {}),
  };
  const res = await fetch(whepUrl, { method: "POST", headers, body: offerSdp, cache: "no-store" });
  const bodyText = await res.text();
  const location = res.headers.get("Location");
  return {
    ok: res.status === 201,
    status: res.status,
    answerSdp: bodyText,
    resourceUrl: location ? new URL(location, whepUrl).toString() : null,
    etag: res.headers.get("ETag"),
    sessionId,
  };
}

export async function deleteCamdWhep(resourceUrl, sessionId, etag, opts = {}) {
  const headers = { "X-Camd-Session-ID": sessionId, ...signalingHeaders(), ...(opts.extraHeaders || {}) };
  if (etag) headers["If-Match"] = etag;
  try {
    const res = await fetch(resourceUrl, { method: "DELETE", headers });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, status: 0, error: String(err && err.message || err) };
  }
}

// Extracts every "a=candidate:" line from a complete (non-trickle) SDP --
// used to inspect go2rtc's/camd's own advertised candidates for §9.2 point
// 3 / §9.3's candidate checks now that they arrive embedded in the answer
// SDP rather than as separate trickled messages.
export function candidateLinesFromSdp(sdp) {
  return sdp.split("\r\n").filter((l) => l.startsWith("a=candidate:"));
}
