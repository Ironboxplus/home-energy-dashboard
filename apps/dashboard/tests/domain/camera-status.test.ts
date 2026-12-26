import { describe, expect, it } from "vitest";
import { presentCameraStatus } from "@/domain/camera/camera-status";
import { decodeOperaControl } from "@/domain/opera/protocol";

const now = Date.now();
const device = { online: true, connected: true, recording: false, detected: false, width: 2560, height: 1440 };
const status = { checkedAt: new Date(now).toISOString(), device };
describe("camera status truth boundaries", () => {
  it("quiet scenes are healthy standby, not recording failures", () => {
    expect(presentCameraStatus(status, "ok", now).key).toBe("online");
    expect(presentCameraStatus({ ...status, device: { ...device, recording: true } }, "ok", now).key).toBe("recording");
  });
  it("separates unreachable upstream, stale readings, and a reported offline camera", () => {
    expect(presentCameraStatus({ ...status, device: null }, "ok", now).key).toBe("unknown");
    expect(presentCameraStatus(status, "unavailable", now).key).toBe("unknown");
    expect(presentCameraStatus(status, "ok", now + 30_001).key).toBe("unknown");
    expect(presentCameraStatus({ ...status, device: { ...device, connected: false } }, "ok", now).key).toBe("offline");
  });
  it("never fabricates a healthy first reading or treats denied access as an outage", () => {
    expect(presentCameraStatus(null, "checking", now).key).toBe("checking");
    expect(presentCameraStatus(status, "unauthorized", now).key).toBe("unauthorized");
  });
});
it("accepts 100x only on the transcoded stream", () => {
  const play = { v: 2, type: "PLAY", streamId: 1, items: [{ key: "rec:a" }], variant: "h264", speed: 100, startMs: 0, follow: true };
  expect(decodeOperaControl(play).speed).toBe(100);
  expect(() => decodeOperaControl({ ...play, variant: "copy" })).toThrow();
});
