import { describe, expect, it } from "vitest";
import { GPU_BUSY_PERCENT, gpuChipDetail, gpuChipLabel, gpuIsBusy, gpuLoadPercent, SseDataLines } from "@/domain/camera/gpu-load";

const sample = (gpu: number, enc: number, dec: number) => ({ gpu, enc, dec, at: "2026-10-10T04:30:45.123Z" });

describe("gpu chip numbers", () => {
  it("shows the busiest of decoder, encoder and whole card", () => {
    expect(gpuLoadPercent(sample(10, 20, 30))).toBe(30);
    expect(gpuLoadPercent(sample(10, 80, 30))).toBe(80);
    expect(gpuLoadPercent(sample(95, 80, 30))).toBe(95);
    expect(gpuChipLabel(sample(10, 80, 30))).toBe("显卡 80%");
  });

  it("spells out the breakdown for the tooltip", () => {
    expect(gpuChipDetail(sample(91, 12, 100))).toBe("解码 100% · 编码 12% · 整体 91%");
  });

  it("turns amber at 90 and not before", () => {
    expect(GPU_BUSY_PERCENT).toBe(90);
    expect(gpuIsBusy(sample(0, 0, 89))).toBe(false);
    expect(gpuIsBusy(sample(0, 0, 90))).toBe(true);
    expect(gpuIsBusy(sample(100, 0, 0))).toBe(true);
  });
});

describe("SseDataLines", () => {
  it("returns complete data lines and ignores everything else", () => {
    const lines = new SseDataLines();
    expect(lines.push("retry: 3000\n\n: keepalive\n\nevent: gpu\ndata: {\"a\":1}\n\n")).toEqual(["{\"a\":1}"]);
  });

  it("holds back a line cut by a network read until its newline arrives", () => {
    const lines = new SseDataLines();
    expect(lines.push("data: {\"gpu\"")).toEqual([]);
    expect(lines.push(":5}\n")).toEqual(["{\"gpu\":5}"]);
    expect(lines.push("\n")).toEqual([]);
  });

  it("handles CRLF and several events in one read", () => {
    const lines = new SseDataLines();
    expect(lines.push("data: 1\r\n\r\ndata: 2\r\n\r\ndata: 3")).toEqual(["1", "2"]);
  });
});
