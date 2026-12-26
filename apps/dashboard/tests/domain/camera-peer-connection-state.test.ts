import { describe, expect, it } from "vitest";
import { fencedGetStats, isPeerConnectionAlive, isPeerConnectionGone, peerConnectionState, watchPeerConnectionState } from "@/domain/camera/peer-connection-state";

type View = { connectionState?: RTCPeerConnectionState; iceConnectionState: RTCIceConnectionState };

/** Chrome 74 (荣耀 9X): RTCPeerConnection.connectionState does not exist. */
function chrome74(ice: RTCIceConnectionState): View {
  return { iceConnectionState: ice };
}

describe("peerConnectionState", () => {
  it("uses connectionState when the browser has it", () => {
    expect(peerConnectionState({ connectionState: "failed", iceConnectionState: "connected" })).toBe("failed");
  });

  it("derives the aggregate state from ICE on Chrome 74", () => {
    expect(peerConnectionState(chrome74("new"))).toBe("new");
    expect(peerConnectionState(chrome74("checking"))).toBe("connecting");
    expect(peerConnectionState(chrome74("connected"))).toBe("connected");
    expect(peerConnectionState(chrome74("completed"))).toBe("connected");
    expect(peerConnectionState(chrome74("disconnected"))).toBe("disconnected");
    expect(peerConnectionState(chrome74("failed"))).toBe("failed");
    expect(peerConnectionState(chrome74("closed"))).toBe("closed");
  });
});

describe("isPeerConnectionAlive", () => {
  it("treats new/connecting/connected as alive, on every browser", () => {
    for (const state of ["new", "connecting", "connected"] as const) {
      expect(isPeerConnectionAlive({ connectionState: state, iceConnectionState: "new" })).toBe(true);
    }
    for (const ice of ["new", "checking", "connected", "completed"] as const) {
      expect(isPeerConnectionAlive(chrome74(ice))).toBe(true);
    }
  });

  it("treats disconnected/failed/closed as dead, on every browser", () => {
    for (const state of ["disconnected", "failed", "closed"] as const) {
      expect(isPeerConnectionAlive({ connectionState: state, iceConnectionState: "connected" })).toBe(false);
      expect(isPeerConnectionAlive(chrome74(state))).toBe(false);
    }
  });

  it("isPeerConnectionGone is only failed or closed", () => {
    expect(isPeerConnectionGone(chrome74("failed"))).toBe(true);
    expect(isPeerConnectionGone(chrome74("closed"))).toBe(true);
    expect(isPeerConnectionGone(chrome74("disconnected"))).toBe(false);
    expect(isPeerConnectionGone({ connectionState: "connected", iceConnectionState: "failed" })).toBe(false);
  });
});

describe("watchPeerConnectionState", () => {
  class Pc extends EventTarget implements View {
    connectionState?: RTCPeerConnectionState;
    iceConnectionState: RTCIceConnectionState = "new";
  }

  it("reports ICE-driven changes on Chrome 74, where connectionstatechange never fires", () => {
    const pc = new Pc();
    const seen: string[] = [];
    watchPeerConnectionState(pc, (state) => seen.push(state));
    pc.iceConnectionState = "checking";
    pc.dispatchEvent(new Event("iceconnectionstatechange"));
    pc.iceConnectionState = "completed";
    pc.dispatchEvent(new Event("iceconnectionstatechange"));
    pc.iceConnectionState = "failed";
    pc.dispatchEvent(new Event("iceconnectionstatechange"));
    expect(seen).toEqual(["connecting", "connected", "failed"]);
  });

  it("reports each aggregate change once when both events fire, and stops after unsubscribe", () => {
    const pc = new Pc();
    pc.connectionState = "new";
    const seen: string[] = [];
    const stop = watchPeerConnectionState(pc, (state) => seen.push(state));
    pc.iceConnectionState = "checking";
    pc.dispatchEvent(new Event("iceconnectionstatechange"));
    pc.connectionState = "connecting";
    pc.dispatchEvent(new Event("connectionstatechange"));
    pc.iceConnectionState = "connected";
    pc.dispatchEvent(new Event("iceconnectionstatechange"));
    pc.connectionState = "connected";
    pc.dispatchEvent(new Event("connectionstatechange"));
    stop();
    pc.connectionState = "failed";
    pc.dispatchEvent(new Event("connectionstatechange"));
    expect(seen).toEqual(["connecting", "connected"]);
  });
});

describe("fencedGetStats", () => {
  it("hands the report over while the session is still the current one", async () => {
    const report = new Map() as unknown as RTCStatsReport;
    await expect(fencedGetStats({ getStats: async () => report }, () => true)).resolves.toBe(report);
  });

  it("drops a report that arrives after the session was replaced", async () => {
    let current = true;
    const pending = fencedGetStats({ getStats: async () => new Map() as unknown as RTCStatsReport }, () => current);
    current = false;
    await expect(pending).resolves.toBeNull();
  });

  it("swallows getStats() rejecting on a closed connection instead of leaking an unhandled rejection", async () => {
    let calls = 0;
    const isCurrent = () => {
      calls += 1;
      return true;
    };
    await expect(fencedGetStats({ getStats: () => Promise.reject(new Error("InvalidStateError")) }, isCurrent)).resolves.toBeNull();
    await expect(fencedGetStats({ getStats: () => { throw new Error("closed"); } }, isCurrent)).resolves.toBeNull();
    // A failed getStats() has no report to fence, so the currency check is never consulted.
    expect(calls).toBe(0);
  });

  it("asks whether the session is current exactly once per delivered report", async () => {
    let calls = 0;
    const isCurrent = () => {
      calls += 1;
      return true;
    };
    const report = new Map() as unknown as RTCStatsReport;
    await expect(fencedGetStats({ getStats: async () => report }, isCurrent)).resolves.toBe(report);
    expect(calls).toBe(1);
  });
});
