import { describe, expect, it } from "vitest";
import {
  boundPowerSeries,
  downsamplePowerSamples,
  POWER_SERIES_MAX_POINTS,
  POWER_WINDOW_MS,
  powerWindowStart,
  trimToPowerWindow,
} from "@/domain/power-window";

const sample = (observedAt: string, valueInteger: number) => ({ observedAt, valueInteger });

describe("power window", () => {
  it("starts exactly 24 hours before now", () => {
    expect(powerWindowStart(new Date("2026-09-07T10:00:00.000Z"))).toBe("2026-09-06T10:00:00.000Z");
  });

  it("keeps only samples inside the window", () => {
    const kept = trimToPowerWindow([
      sample("2026-09-06T09:59:59.999Z", 1),
      sample("2026-09-06T10:00:00.000Z", 2),
      sample("2026-09-07T09:00:00.000Z", 3),
    ], new Date("2026-09-07T10:00:00.000Z"));
    expect(kept.map((point) => point.valueInteger)).toEqual([2, 3]);
  });

  it("emits the real minimum and maximum of each bucket, never an average", () => {
    const points = downsamplePowerSamples([
      sample("2026-09-07T00:00:00.000Z", 500),
      sample("2026-09-07T00:03:00.000Z", 100),
      sample("2026-09-07T00:07:00.000Z", 900),
      sample("2026-09-07T00:09:00.000Z", 400),
    ], 10 * 60_000);
    // 100 and 900 are both real readings and both survive; 500/400 do not.
    // Order follows the clock, not the value.
    expect(points).toEqual([
      sample("2026-09-07T00:03:00.000Z", 100),
      sample("2026-09-07T00:07:00.000Z", 900),
    ]);
  });

  it("emits a flat bucket once rather than twice", () => {
    const points = downsamplePowerSamples([
      sample("2026-09-07T00:01:00.000Z", 250),
      sample("2026-09-07T00:04:00.000Z", 250),
    ], 10 * 60_000);
    expect(points).toEqual([sample("2026-09-07T00:01:00.000Z", 250)]);
  });

  it("anchors buckets to the clock so the same data reduces identically", () => {
    const samples = [
      sample("2026-09-07T00:09:00.000Z", 10),
      sample("2026-09-07T00:11:00.000Z", 20),
    ];
    // Two adjacent 10-minute buckets, so both readings survive — an anchor on
    // the first sample would have merged them into one bucket and dropped one.
    expect(downsamplePowerSamples(samples, 10 * 60_000)).toEqual(samples);
  });

  it("preserves the window's true peak and trough across downsampling", () => {
    const samples = Array.from({ length: 2_000 }, (_, index) =>
      sample(new Date(Date.UTC(2026, 8, 6, 12, 0, 0) + index * 43_000).toISOString(), 300 + (index % 7)));
    const spiked = [
      ...samples.slice(0, 900),
      sample("2026-09-06T22:59:00.000Z", 4_321),
      sample("2026-09-06T23:01:00.000Z", 7),
      ...samples.slice(900),
    ];
    const reduced = downsamplePowerSamples(spiked);
    expect(reduced.map((point) => point.valueInteger)).toContain(4_321);
    expect(reduced.map((point) => point.valueInteger)).toContain(7);
  });

  it("bounds a live-merged series without letting it fall out of 24 hours", () => {
    const now = new Date("2026-09-07T12:00:00.000Z");
    // Denser than the bucketing alone can absorb: 3000 raw samples across the
    // window, which is the real order of magnitude measured in production.
    const raw = Array.from({ length: 3_000 }, (_, index) =>
      sample(new Date(now.getTime() - POWER_WINDOW_MS + index * 28_000).toISOString(), index % 1_000));
    const bounded = boundPowerSeries(raw, now);
    expect(bounded.length).toBeLessThanOrEqual(POWER_SERIES_MAX_POINTS);
    // Still a 24-hour chart: the oldest surviving point is near the window
    // start, not merely the newest 288 samples.
    expect(new Date(bounded[0]!.observedAt).getTime() - (now.getTime() - POWER_WINDOW_MS)).toBeLessThan(60 * 60_000);
    expect(bounded.at(-1)!.observedAt).toBe(raw.at(-1)!.observedAt);
  });

  it("leaves a short series untouched", () => {
    const now = new Date("2026-09-07T12:00:00.000Z");
    const raw = [sample("2026-09-07T11:00:00.000Z", 5), sample("2026-09-07T11:30:00.000Z", 6)];
    expect(boundPowerSeries(raw, now)).toEqual(raw);
  });
});
