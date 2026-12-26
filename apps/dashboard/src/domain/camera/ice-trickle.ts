// PLAN_CAM_ICE_TRICKLE step 2: the browser posts its offer the moment it has
// one, and sends each ICE candidate it finds afterwards as a WHEP trickle
// PATCH (RFC 9725 §4.3, body format RFC 8840 "application/trickle-ice-
// sdpfrag"). Pure string work, kept here so it is testable without a
// browser; the shape matches what go2rtc's own parser accepts
// (apps/go2rtc/internal/webrtc/whep_sdp.go: session-level ice-ufrag/ice-pwd,
// then one m= section per mid carrying `a=mid` and its `a=candidate` lines).

export type LocalIceCredentials = { readonly ufrag: string; readonly pwd: string };

/** The first media section's ice-ufrag/ice-pwd and mid from a local SDP. */
export function localIceParameters(sdp: string): { readonly credentials: LocalIceCredentials; readonly mid: string } | null {
  const lines = sdp.split(/\r?\n/);
  let ufrag: string | null = null;
  let pwd: string | null = null;
  let mid: string | null = null;
  for (const line of lines) {
    if (ufrag === null && line.startsWith("a=ice-ufrag:")) ufrag = line.slice("a=ice-ufrag:".length).trim();
    else if (pwd === null && line.startsWith("a=ice-pwd:")) pwd = line.slice("a=ice-pwd:".length).trim();
    else if (mid === null && line.startsWith("a=mid:")) mid = line.slice("a=mid:".length).trim();
  }
  return ufrag && pwd && mid !== null ? { credentials: { ufrag, pwd }, mid } : null;
}

/**
 * Which kind of media section the fragment's m= line describes. The live
 * preview trickles against its video section; a MediaDataSession has only an
 * SCTP section, and RFC 8840 wants the fragment's m= line to match the
 * section the candidates belong to.
 */
export type TrickleMediaType = "video" | "application";

function trickleMediaLine(mediaType: TrickleMediaType): string {
  return mediaType === "application" ? "m=application 9 UDP/DTLS/SCTP webrtc-datachannel" : "m=video 9 UDP/TLS/RTP/SAVPF 0";
}

/**
 * One trickle PATCH body. `candidates` are RTCIceCandidate.candidate strings
 * ("candidate:..."); empty ones (Chrome's end-of-generation marker) are
 * skipped. The same ufrag as the offer, so go2rtc treats it as trickle, never
 * as an ICE restart. `mediaType` picks the m= line (video by default).
 */
export function buildTrickleFragment(
  credentials: LocalIceCredentials,
  mid: string,
  candidates: readonly string[],
  endOfCandidates: boolean,
  mediaType: TrickleMediaType = "video",
): string {
  const lines = [
    `a=ice-ufrag:${credentials.ufrag}`,
    `a=ice-pwd:${credentials.pwd}`,
    trickleMediaLine(mediaType),
    `a=mid:${mid}`,
    ...candidates.filter((candidate) => candidate.trim().length > 0).map((candidate) => `a=${candidate.startsWith("candidate:") ? candidate : `candidate:${candidate}`}`),
  ];
  if (endOfCandidates) lines.push("a=end-of-candidates");
  return `${lines.join("\r\n")}\r\n`;
}
