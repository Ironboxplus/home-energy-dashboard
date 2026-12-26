// End-to-end acceptance for the camera media plane, asserted from OUTSIDE
// the house against the real public origin.
//
// The chain this exercises, none of which any other test covers together:
//
//   https://home.example.com  (traefik + TLS on the BWH edge)
//     -> frps  -> the dashboard's own frpc  -> the dashboard container
//     -> requireCameraAccess (password session; 401 for anyone without one)
//     -> CAMERA_SIGNAL_RUNG0_URL = http://192.168.48.1:1984  (frp STCP visitor)
//     -> frps -> the home PC's own frpc -> go2rtc on 192.168.4.100:1984
//
// Every earlier camera acceptance run in this repo was green while this
// chain was broken end to end, because each test only ever checked one link
// from a machine that could reach it. In particular .88 -- the machine that
// actually issues the upstream request -- has never been able to reach
// 10.10.10.11, which is what CAMERA_SIGNAL_RUNG0_URL pointed at until
// 2026-09-09.
//
// The password is read from a file, never passed on a command line: the SSH
// tooling used to drive this persists every argv it runs. Run it on .88,
// where the file already exists as the docker secret's source:
//
//   CAMERA_PASSWORD_FILE=/srv/home-energy/private/dashboard_camera_password \
//     node production-signal.test.mjs https://home.example.com
//
// Note the login endpoint is rate limited to 5 attempts per 10 minutes per
// hashed egress. This script spends exactly one.
import { readFileSync } from "node:fs";
import { candidateLinesFromSdp } from "./whep-post.mjs";
import { STATIC_OFFER, isPublicIPv4, parseCandidate, summariseCandidates } from "./static-offer.mjs";

const origin = process.argv[2] || "https://home.example.com";
const passwordFile = process.env.CAMERA_PASSWORD_FILE;
if (!passwordFile) {
  console.error("CAMERA_PASSWORD_FILE must point at the file holding the camera password (never pass the value itself)");
  process.exit(2);
}

const failures = [];
function check(condition, message) {
  if (!condition) failures.push(message);
}

// The session cookie is carried by hand rather than with a cookie jar so
// this stays dependency-free; only the name/value pair matters here.
function sessionCookieFrom(response) {
  const raw = response.headers.getSetCookie?.() ?? [];
  for (const line of raw) {
    const [pair] = line.split(";");
    if (pair && pair.includes("=")) return pair;
  }
  return null;
}

// 1. Unauthenticated signalling must be refused BEFORE any upstream is
//    contacted. A 503 here would mean the route is answering "camera not
//    deployed" to strangers, which both leaks deployment state and hides a
//    misconfiguration behind a plausible-looking message.
const anonymous = await fetch(`${origin}/api/v1/camera/signal?rung=0`, {
  method: "POST",
  headers: { "Content-Type": "application/sdp" },
  body: STATIC_OFFER,
});
check(anonymous.status === 401, `unauthenticated signal POST should be 401, got ${anonymous.status}`);

// 2. Log in with the one password.
const password = readFileSync(passwordFile, "utf8").trim();
const login = await fetch(`${origin}/api/v1/camera/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ password }),
});
check(login.status === 200, `login should be 200, got ${login.status}`);
const cookie = sessionCookieFrom(login);
check(cookie !== null, "login returned no Set-Cookie");

// 3. The access endpoint must hand back a usable TURN server. go2rtc at
//    home offers STUN-derived candidates only, so if this list is empty a
//    viewer behind a symmetric NAT has no relay and the session can only
//    work by luck.
const access = await fetch(`${origin}/api/v1/camera/access`, { headers: { cookie } });
const accessBody = await access.json();
check(access.status === 200, `access should be 200 once logged in, got ${access.status}`);
check(accessBody.state === "allowed", `access state should be "allowed", got ${JSON.stringify(accessBody.state)}`);
const iceServers = Array.isArray(accessBody.ice_servers) ? accessBody.ice_servers : [];
check(iceServers.length > 0, "access returned no ice_servers -- CAMERA_TURN_URLS or OPERA_TURN_SECRET_FILE is missing");
for (const server of iceServers) {
  const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
  check(
    urls.every((u) => /^turn:/i.test(u)),
    `ice_servers carried a non-turn: URL (${urls.join(", ")})`,
  );
  // Ephemeral, HMAC-derived, TTL-bounded -- a static username would mean
  // the shared secret is being handed out instead of used.
  check(/^\d+:/.test(String(server.username ?? "")), `TURN username is not an expiry-prefixed REST credential: ${server.username}`);
}

// 4. The actual relay. 201 + an answer SDP means .88 reached go2rtc on .11.
const signal = await fetch(`${origin}/api/v1/camera/signal?rung=0`, {
  method: "POST",
  headers: { "Content-Type": "application/sdp", cookie },
  body: STATIC_OFFER,
});
const answerSdp = await signal.text();
check(signal.status === 201, `authenticated signal POST should be 201, got ${signal.status} (${answerSdp.slice(0, 160)})`);
check(
  (signal.headers.get("content-type") || "").includes("application/sdp"),
  `answer content-type should be application/sdp, got ${signal.headers.get("content-type")}`,
);
// The upstream's Location header names an address on .11; the route strips
// it deliberately and this asserts it stays stripped.
check(signal.headers.get("location") === null, "the relayed answer leaked upstream's Location header");

const candidates = candidateLinesFromSdp(answerSdp).map(parseCandidate);
check(candidates.length > 0, "relayed answer carried no ICE candidates");
check(
  candidates.some((c) => c.typ === "srflx" && isPublicIPv4(c.ip)),
  "relayed answer carried no public srflx candidate -- media cannot reach a viewer outside the house",
);

console.log(
  JSON.stringify(
    {
      origin,
      anonymousSignalStatus: anonymous.status,
      loginStatus: login.status,
      accessState: accessBody.state,
      turnUrlCount: iceServers.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls])).length,
      signalStatus: signal.status,
      answerBytes: Buffer.byteLength(answerSdp),
      candidates: summariseCandidates(candidates),
      failures,
    },
    null,
    2,
  ),
);

if (failures.length > 0) process.exit(1);
