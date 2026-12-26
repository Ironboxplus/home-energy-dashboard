import { describe, expect, it } from "vitest";
import { buildTrickleFragment, localIceParameters } from "@/domain/camera/ice-trickle";

const OFFER = [
  "v=0",
  "o=- 1 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  "a=ice-ufrag:AbCd",
  "a=ice-pwd:0123456789abcdefghijkl",
  "a=mid:0",
  "a=recvonly",
  "",
].join("\r\n");

describe("localIceParameters", () => {
  it("reads the offer's own ICE credentials and mid", () => {
    expect(localIceParameters(OFFER)).toEqual({ credentials: { ufrag: "AbCd", pwd: "0123456789abcdefghijkl" }, mid: "0" });
  });

  it("has nothing to say for an SDP without credentials", () => {
    expect(localIceParameters("v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\n")).toBeNull();
  });
});

describe("buildTrickleFragment", () => {
  const credentials = { ufrag: "AbCd", pwd: "0123456789abcdefghijkl" };

  it("carries the offer's credentials, the mid, and each candidate as an a= line", () => {
    const fragment = buildTrickleFragment(credentials, "0", ["candidate:1 1 udp 2122260223 192.0.2.1 50000 typ host", "candidate:2 1 udp 41885439 198.51.100.7 61000 typ relay raddr 0.0.0.0 rport 0"], false);
    expect(fragment).toBe([
      "a=ice-ufrag:AbCd",
      "a=ice-pwd:0123456789abcdefghijkl",
      "m=video 9 UDP/TLS/RTP/SAVPF 0",
      "a=mid:0",
      "a=candidate:1 1 udp 2122260223 192.0.2.1 50000 typ host",
      "a=candidate:2 1 udp 41885439 198.51.100.7 61000 typ relay raddr 0.0.0.0 rport 0",
      "",
    ].join("\r\n"));
  });

  it("skips Chrome's empty end-of-generation candidate and marks the end once gathering is complete", () => {
    const fragment = buildTrickleFragment(credentials, "0", [""], true);
    expect(fragment).not.toContain("a=candidate");
    expect(fragment.endsWith("a=end-of-candidates\r\n")).toBe(true);
  });
});
