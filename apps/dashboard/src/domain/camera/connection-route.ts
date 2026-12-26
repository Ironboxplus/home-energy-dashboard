// The live preview's 连接线路 control (user, 2026-09-26: "webrtc向用户暴露的设置
// 项呢"): which network path the picture may take.
//
//   auto   -- today's behaviour: every path is tried at once (the browser gets
//             STUN and TURN, the server starts hole-punch-first and downgrades
//             only after an observed failure), and ICE keeps the best one.
//   direct -- only paths that do not go through the relay server: the browser
//             is given no TURN server, and the server is told never to
//             downgrade (X-Camera-Manual-Direct, PLAN_GO2RTC.md §7.2 row 4).
//   relay  -- only the relay server: the browser's RTCPeerConnection uses
//             iceTransportPolicy "relay", and the server starts go2rtc on
//             COTURN straight away (X-Camera-Manual-Relay).
//
// Pure, so the translation from a choice to ICE config and headers is
// testable without a browser.

export const CAMERA_CONNECTION_ROUTES = ["auto", "direct", "relay"] as const;
export type CameraConnectionRoute = (typeof CAMERA_CONNECTION_ROUTES)[number];

export function isCameraConnectionRoute(value: unknown): value is CameraConnectionRoute {
  return typeof value === "string" && (CAMERA_CONNECTION_ROUTES as readonly string[]).includes(value);
}

function isTurnUrl(url: string): boolean {
  return /^turns?:/i.test(url.trim());
}

export type BrowserIceConfiguration = {
  iceServers: RTCIceServer[];
  iceTransportPolicy: RTCIceTransportPolicy;
  bundlePolicy: RTCBundlePolicy;
};

/**
 * The browser-side RTCConfiguration for a route, from the access probe's servers.
 *
 * bundlePolicy is "max-bundle" on every route: go2rtc always answers with
 * every section bundled on one transport, so gathering separate candidates
 * for the audio section (and, without bundling, allocating a TURN session for
 * it) only cost coturn two extra allocations per connect that were torn down a
 * second later (production log, 2026-12-27).
 */
export function browserIceConfiguration(route: CameraConnectionRoute, servers: readonly RTCIceServer[]): BrowserIceConfiguration {
  if (route === "relay") return { iceServers: [...servers], iceTransportPolicy: "relay", bundlePolicy: "max-bundle" };
  if (route === "auto") return { iceServers: [...servers], iceTransportPolicy: "all", bundlePolicy: "max-bundle" };
  const withoutTurn: RTCIceServer[] = [];
  for (const server of servers) {
    const urls = (Array.isArray(server.urls) ? server.urls : [server.urls]).filter((url) => !isTurnUrl(url));
    if (urls.length > 0) withoutTurn.push({ urls });
  }
  return { iceServers: withoutTurn, iceTransportPolicy: "all", bundlePolicy: "max-bundle" };
}

/** Whether the relay route can work at all with these servers. */
export function relayRouteAvailable(servers: readonly RTCIceServer[]): boolean {
  return servers.some((server) => (Array.isArray(server.urls) ? server.urls : [server.urls]).some(isTurnUrl));
}

/** The request headers that tell the signal route about the choice. */
export function connectionRouteHeaders(route: CameraConnectionRoute): Record<string, string> {
  if (route === "direct") return { "X-Camera-Manual-Direct": "1" };
  if (route === "relay") return { "X-Camera-Manual-Relay": "1" };
  return {};
}
