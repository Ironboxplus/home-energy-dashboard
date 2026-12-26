import { describe, expect, it } from "vitest";
import { acceptSegmentChunk, createSegmentAssembly, isSegmentComplete } from "@/domain/opera/reassembly";
import { streamFrame } from "../support/opera-stream-frame";
import { creditMessage, decodeOperaControl, decodeOperaMediaFrame, playMessage, stopMessage } from "@/domain/opera/protocol";

describe("OPRA browser protocol", () => {
  it("decodes strict big-endian stream frames and rejects declared-length lies", () => {
    const decoded = decodeOperaMediaFrame(streamFrame({ segment: 4_294_967_305, payload: [1, 2, 3], total: 3 }));
    expect(decoded.type).toBe("STREAM");
    expect(decoded.absoluteOffset).toBe(4_294_967_305n); expect([...decoded.payload]).toEqual([1, 2, 3]);
    const broken = streamFrame({ payload: [1] }); new DataView(broken).setUint32(32, 2, false);
    expect(() => decodeOperaMediaFrame(broken)).toThrow(/bounds/);
  });

  it("reassembles a segment from unordered chunks, accepts a byte-identical retransmission and rejects a conflicting one", () => {
    const assembly = createSegmentAssembly(6);
    const second = decodeOperaMediaFrame(streamFrame({ chunkOffset: 3, payload: [4, 5, 6] }));
    acceptSegmentChunk(assembly, second);
    expect(isSegmentComplete(assembly)).toBe(false);
    acceptSegmentChunk(assembly, decodeOperaMediaFrame(streamFrame({ chunkOffset: 0, payload: [1, 2, 3] })));
    acceptSegmentChunk(assembly, second);
    expect(isSegmentComplete(assembly)).toBe(true); expect([...assembly.bytes]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(() => acceptSegmentChunk(assembly, decodeOperaMediaFrame(streamFrame({ chunkOffset: 2, payload: [9, 4] })))).toThrow(/conflicting overlap/);
    expect(() => acceptSegmentChunk(assembly, decodeOperaMediaFrame(streamFrame({ total: 7, payload: [1] })))).toThrow(/changed length/);
  });

  it("builds PLAY, CREDIT and STOP and reads back the server's stream messages", () => {
    const play = playMessage(7, { key: "rec:a", follow: true, startMs: 1500.4, variant: "copy", speed: 1 });
    expect(decodeOperaControl(JSON.stringify(play))).toMatchObject({ type: "PLAY", streamId: 7, items: [{ key: "rec:a" }], follow: true, startMs: 1500, variant: "copy", speed: 1 });
    // One start, whatever the day holds after it: the message is a few dozen bytes.
    expect(JSON.stringify(play).length).toBeLessThan(150);
    expect(playMessage(8, { key: "media:x", startMs: 0, variant: "copy", speed: 1 })).not.toHaveProperty("follow");
    expect(decodeOperaControl(JSON.stringify(creditMessage(7, 30_000.2)))).toMatchObject({ type: "CREDIT", untilMs: 30_000 });
    expect(decodeOperaControl(JSON.stringify(stopMessage(7)))).toMatchObject({ type: "STOP", streamId: 7 });
    expect(decodeOperaControl('{"v":2,"type":"SINIT","streamId":7,"mime":"video/mp4; codecs=\\"avc1.640028\\""}').mime).toContain("avc1");
    expect(decodeOperaControl('{"v":2,"type":"SPART","streamId":7,"index":1,"key":"media:b","mediaStartMs":15000,"sourceStartMs":0}').mediaStartMs).toBe(15_000);
    expect(decodeOperaControl('{"v":2,"type":"SEND","streamId":7,"segments":12}').segments).toBe(12);
  });

  it("rejects stream messages that lack what they need", () => {
    expect(() => decodeOperaControl('{"v":2,"type":"PLAY","streamId":7,"items":[{"key":"a"}],"startMs":0,"variant":"copy","speed":4}')).toThrow(/h264/);
    expect(() => decodeOperaControl('{"v":2,"type":"SINIT","streamId":7}')).toThrow(/mime/);
    expect(() => decodeOperaControl('{"v":2,"type":"SEND","streamId":7}')).toThrow(/segment/);
    expect(() => decodeOperaControl('{"v":2,"type":"CREDIT","streamId":7}')).toThrow(/limit/);
  });
});
