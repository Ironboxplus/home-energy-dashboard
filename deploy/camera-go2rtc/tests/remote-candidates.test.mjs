// Asserts that go2rtc's answer SDP is actually routable from off-LAN, run
// from the machine that will really do the signalling (.88), through the
// path it will really use (the frp STCP visitor on 192.168.48.1).
//
// Why this exists as a separate test from passthrough.test.ps1: that one
// runs ON .11 and its whole point is the NEGATIVE claim that go2rtc binds
// the physical NIC only. It can prove nothing about whether a viewer
// outside the house can reach the media, because .11 reaches itself. Until
// 2026-09-09 the answer SDP carried exactly one candidate --
// `192.168.4.100:8555`, a private address -- and every acceptance run was
// green anyway, because nothing ever asserted from the far side. That
// single-candidate answer made remote viewing structurally impossible, not
// merely unreliable: with `ice_servers: []` pion gathers host candidates
// only, so there was no public mapping to offer in the first place.
//
// This test stops at go2rtc's own front door on purpose -- no dashboard, no
// auth, no public origin -- so a failure here means the go2rtc config
// regressed and nothing else. production-signal.test.mjs covers the rest of
// the chain.
//
// Run:  node remote-candidates.test.mjs [apiBase] [streamName]
import { postGo2rtcWhep, candidateLinesFromSdp } from "../../camera-accept/whep-post.mjs";
import { STATIC_OFFER, isPublicIPv4, parseCandidate, summariseCandidates } from "../../camera-accept/static-offer.mjs";

const apiBase = process.argv[2] || "http://192.168.48.1:1984";
const streamName = process.argv[3] || "cam158";

const failures = [];
function check(condition, message) {
  if (!condition) failures.push(message);
}

const res = await postGo2rtcWhep(apiBase, streamName, STATIC_OFFER);
check(res.status === 201, `expected HTTP 201 from ${res.url}, got ${res.status}`);

const candidates = candidateLinesFromSdp(res.answerSdp).map(parseCandidate);
check(candidates.length > 0, "answer SDP carried no a=candidate: lines at all");

check(
  candidates.some((c) => c.ip === "192.168.4.100"),
  "answer has no 192.168.4.100 host candidate -- the LAN path regressed",
);

check(
  candidates.some((c) => isPublicIPv4(c.ip)),
  "answer has no candidate on a public address -- a viewer outside this LAN cannot reach the media. " +
    "Check webrtc.ice_servers (must name a reachable STUN server) and the `stun:8555` entry under webrtc.candidates.",
);

// A srflx candidate specifically, not just any public address: the static
// `stun:8555` entry also produces a public candidate, but it asserts a port
// mapping nothing verified. srflx is the one the STUN server actually
// observed. Losing it while keeping the static one would leave a green test
// and a dead media path.
check(
  candidates.some((c) => c.typ === "srflx"),
  "answer has no srflx candidate -- pion did not reach the STUN server, so the only public candidate left is the unverified static one",
);

// The overlay addresses must never appear: .88 does not reach them, and a
// viewer's browser certainly does not, so they would only waste ICE
// checking time -- and their presence would mean filters.ips stopped
// working.
for (const forbidden of ["10.10.10.11", "10.126.126.1", "100.82.4.56"]) {
  check(
    !candidates.some((c) => c.ip === forbidden),
    `answer leaked the overlay address ${forbidden} as an ICE candidate`,
  );
}

const nonUdp = candidates.filter((c) => c.transport !== "udp");
check(nonUdp.length === 0, `answer carried non-UDP candidates: ${nonUdp.map((c) => c.transport).join(", ")}`);

console.log(
  JSON.stringify(
    {
      apiBase,
      streamName,
      status: res.status,
      answerBytes: Buffer.byteLength(res.answerSdp),
      candidates: summariseCandidates(candidates),
      failures,
    },
    null,
    2,
  ),
);

if (failures.length > 0) process.exit(1);
