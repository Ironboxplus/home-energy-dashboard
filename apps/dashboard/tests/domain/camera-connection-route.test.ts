import { describe, expect, it } from "vitest";
import { browserIceConfiguration, connectionRouteHeaders, isCameraConnectionRoute, relayRouteAvailable } from "@/domain/camera/connection-route";

const SERVERS: RTCIceServer[] = [
  { urls: ["stun:203.0.113.10:61000"] },
  { urls: ["turn:203.0.113.10:61000?transport=udp", "turn:203.0.113.10:61000?transport=tcp"], username: "u", credential: "c" },
];

describe("browserIceConfiguration", () => {
  it("auto keeps every server and every path", () => {
    expect(browserIceConfiguration("auto", SERVERS)).toEqual({ iceServers: SERVERS, iceTransportPolicy: "all" });
  });

  it("direct hands the browser no relay server at all", () => {
    const { iceServers, iceTransportPolicy } = browserIceConfiguration("direct", SERVERS);
    expect(iceTransportPolicy).toBe("all");
    expect(iceServers).toEqual([{ urls: ["stun:203.0.113.10:61000"] }]);
  });

  it("relay allows only relayed candidates", () => {
    expect(browserIceConfiguration("relay", SERVERS)).toEqual({ iceServers: SERVERS, iceTransportPolicy: "relay" });
  });
});

describe("relayRouteAvailable", () => {
  it("needs a TURN server", () => {
    expect(relayRouteAvailable(SERVERS)).toBe(true);
    expect(relayRouteAvailable([{ urls: "stun:example.org" }])).toBe(false);
    expect(relayRouteAvailable([])).toBe(false);
  });
});

describe("connectionRouteHeaders", () => {
  it("names the choice to the signal route, and says nothing for auto", () => {
    expect(connectionRouteHeaders("auto")).toEqual({});
    expect(connectionRouteHeaders("direct")).toEqual({ "X-Camera-Manual-Direct": "1" });
    expect(connectionRouteHeaders("relay")).toEqual({ "X-Camera-Manual-Relay": "1" });
  });
});

describe("isCameraConnectionRoute", () => {
  it("accepts only the three routes", () => {
    expect(isCameraConnectionRoute("relay")).toBe(true);
    expect(isCameraConnectionRoute("turn")).toBe(false);
    expect(isCameraConnectionRoute(null)).toBe(false);
  });
});
