import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveWhepSession, type LiveWhepDiagnostics } from "@/features/camera/live-whep-session";
import { FakePeerConnection, whepAnswerResponse } from "./support/fake-webrtc";

class FakeMediaStream {
  addTrack(): void {}
}

beforeEach(() => {
  FakePeerConnection.reset("chrome74");
  vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
  vi.stubGlobal("MediaStream", FakeMediaStream);
  vi.stubGlobal("fetch", vi.fn(async () => whepAnswerResponse()));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LiveWhepSession on Chrome 74 (H6)", () => {
  it("reports the ICE-derived connection state, so the overlay reaches 等待首帧 and a failure is named", async () => {
    const diagnostics: Array<Partial<LiveWhepDiagnostics>> = [];
    const session = await LiveWhepSession.connect("/api/v1/camera/signal", () => undefined, (next) => diagnostics.push(next));
    const pc = FakePeerConnection.last();
    expect(pc.connectionState).toBeUndefined();
    expect(diagnostics).toContainEqual({ connection: "new" });

    pc.setIceState("checking");
    pc.setIceState("connected");
    pc.setIceState("failed");
    const connections = diagnostics.flatMap((entry) => (entry.connection === undefined ? [] : [entry.connection]));
    expect(connections).toEqual(["new", "connecting", "connected", "failed"]);
    expect(diagnostics).toContainEqual({ error: "档1 转码连接失败" });
    session.close();
  });
});
