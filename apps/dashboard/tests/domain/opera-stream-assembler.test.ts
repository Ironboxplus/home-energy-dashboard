import { describe, expect, it } from "vitest";
import { decodeOperaControl, decodeOperaMediaFrame } from "@/domain/opera/protocol";
import { StreamAssembler, type StreamPart } from "@/domain/opera/stream-assembler";
import { streamFrame } from "../support/opera-stream-frame";

function harness() {
  const events: string[] = [];
  const parts: StreamPart[] = [];
  const assembler = new StreamAssembler({
    onInit: (mime, init) => events.push(`init ${mime} ${[...init]}`),
    onSegment: (index, bytes) => events.push(`seg ${index} ${[...bytes]}`),
    onPart: (part) => parts.push(part),
    onEnd: () => events.push("end"),
  });
  const control = (json: string) => assembler.acceptControl(decodeOperaControl(json));
  const frame = (segment: number, chunkOffset: number, payload: number[], total: number) => assembler.acceptFrame(decodeOperaMediaFrame(streamFrame({ segment, chunkOffset, payload, total })));
  return { events, parts, control, frame, assembler };
}

describe("StreamAssembler", () => {
  it("hands over init, then segments in order, then the end, whatever order the channels deliver in", () => {
    const { events, parts, control, frame, assembler } = harness();
    control('{"v":2,"type":"SPART","streamId":1,"index":0,"key":"media:a","mediaStartMs":0,"sourceStartMs":4000}');
    control('{"v":2,"type":"SEND","streamId":1,"segments":2}');
    frame(2, 0, [7, 8], 2);
    frame(1, 2, [5, 6], 4);
    frame(1, 0, [3, 4], 4);
    expect(events).toEqual([]);
    frame(0, 0, [1], 1);
    control('{"v":2,"type":"SINIT","streamId":1,"mime":"video/mp4"}');
    expect(events).toEqual(["init video/mp4 1", "seg 1 3,4,5,6", "seg 2 7,8", "end"]);
    expect(parts).toEqual([{ index: 0, key: "media:a", mediaStartMs: 0, sourceStartMs: 4000 }]);
    expect(assembler.done).toBe(true);
  });

  it("does not end before the last counted segment has fully arrived, and ignores a retransmitted segment", () => {
    const { events, control, frame } = harness();
    control('{"v":2,"type":"SINIT","streamId":1,"mime":"video/mp4"}');
    frame(0, 0, [1], 1);
    control('{"v":2,"type":"SEND","streamId":1,"segments":1}');
    frame(1, 0, [2], 2);
    expect(events).toEqual(["init video/mp4 1"]);
    frame(1, 1, [3], 2);
    frame(1, 0, [2], 2);
    expect(events).toEqual(["init video/mp4 1", "seg 1 2,3", "end"]);
  });
});
