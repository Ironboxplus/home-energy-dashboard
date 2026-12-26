// A canned SDP offer plus the candidate helpers that go with it, shared by
// the two tests that assert on go2rtc's ANSWER.
//
// A real browser offer (probe-offer-sdp.mjs) is the right input when the
// thing under test is codec negotiation. It is the wrong input when the
// thing under test is which ICE candidates go2rtc puts in the answer:
// those come from go2rtc's own config, not from anything in the offer, and
// requiring Chromium would make these checks unrunnable on the two headless
// Linux boxes that are the only places worth running them from.
//
// The values below are the minimum pion's SetRemoteDescription accepts: an
// ice-ufrag, an ice-pwd, a syntactically valid fingerprint (never verified,
// because DTLS is never completed), and one m= section.
export const STATIC_OFFER = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0",
  "a=msid-semantic: WMS",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  "c=IN IP4 0.0.0.0",
  "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:probe",
  "a=ice-pwd:probeprobeprobeprobeprobe",
  "a=ice-options:trickle",
  "a=fingerprint:sha-256 " +
    "00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:" +
    "00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF",
  "a=setup:actpass",
  "a=mid:0",
  "a=recvonly",
  "a=rtcp-mux",
  "a=rtpmap:96 H264/90000",
  "a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
  "",
].join("\r\n");

// Deliberately a predicate over address SHAPE, not an allow-list of known
// addresses: this household's public IP is dynamic (it changed twice in one
// day on 2026-09-09), so a hardcoded expectation would fail for the wrong
// reason every time the ISP relets the lease -- and writing the current
// value into a tracked file is not something this repo does anyway.
export function isPublicIPv4(addr) {
  const parts = String(addr ?? "").split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return false;
  const [a, b] = parts.map(Number);
  if (a === 10 || a === 127 || a === 0) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 169 && b === 254) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT: a mapping here is NOT reachable
  if (a >= 224) return false;
  return true;
}

// "a=candidate:<foundation> <component> <transport> <priority> <ip> <port> typ <type> ..."
export function parseCandidate(line) {
  const f = line.slice("a=candidate:".length).split(" ");
  return { transport: (f[2] || "").toLowerCase(), ip: f[4], port: f[5], typ: f[7] };
}

export function summariseCandidates(candidates) {
  return candidates.map((c) => ({
    // The address is printed for a human reading a failing run; `scope` is
    // what the assertions are actually about.
    ip: c.ip,
    port: c.port,
    typ: c.typ,
    transport: c.transport,
    scope: isPublicIPv4(c.ip) ? "public" : "private",
  }));
}
