import { describe, expect, it } from "vitest";
import { isNightAtInstant, nightIntervals, shanghaiWallClockToInstant, type DaylightDay } from "@/domain/daylight";

describe("shanghaiWallClockToInstant", () => {
  it("converts an Asia/Shanghai wall clock to its UTC instant at a fixed +08:00", () => {
    expect(shanghaiWallClockToInstant("2026-09-07T05:52")).toBe("2026-09-06T21:52:00.000Z");
    expect(shanghaiWallClockToInstant("2026-09-07T18:40")).toBe("2026-09-07T10:40:00.000Z");
  });

  it("accepts an optional seconds component", () => {
    expect(shanghaiWallClockToInstant("2026-09-07T05:52:30")).toBe("2026-09-06T21:52:30.000Z");
  });

  it("returns null for anything that is not this exact wall-clock shape", () => {
    expect(shanghaiWallClockToInstant("2026-09-07T05:52:00.000Z")).toBeNull();
    expect(shanghaiWallClockToInstant("not-a-timestamp")).toBeNull();
    expect(shanghaiWallClockToInstant("")).toBeNull();
  });

  it("rejects a calendar date Date.UTC would otherwise silently roll over", () => {
    expect(shanghaiWallClockToInstant("2026-13-01T05:00")).toBeNull();
    expect(shanghaiWallClockToInstant("2026-02-30T05:00")).toBeNull();
  });
});

describe("nightIntervals", () => {
  const days: DaylightDay[] = [
    { date: "2026-09-06", sunrise: "2026-09-06T05:51", sunset: "2026-09-06T18:41" },
    { date: "2026-09-07", sunrise: "2026-09-07T05:52", sunset: "2026-09-07T18:40" },
  ];

  it("shades sunset to the next day's sunrise", () => {
    const segments = nightIntervals(days, "2026-09-06T00:00:00.000Z", "2026-09-08T00:00:00.000Z");
    expect(segments).toEqual([
      ["2026-09-06T10:41:00.000Z", "2026-09-06T21:52:00.000Z"],
    ]);
  });

  it("clips a segment to the window instead of dropping it when it only partly overlaps", () => {
    // Window starts after sunset but before the sunrise that closes the
    // night -- the leading edge of a 24h window that opens mid-night.
    const segments = nightIntervals(days, "2026-09-06T12:00:00.000Z", "2026-09-07T12:00:00.000Z");
    expect(segments).toEqual([["2026-09-06T12:00:00.000Z", "2026-09-06T21:52:00.000Z"]]);
  });

  it("produces no segment for a day missing sunset, rather than guessing", () => {
    const missingSunset: DaylightDay[] = [
      { date: "2026-09-06", sunrise: "2026-09-06T05:51", sunset: null },
      { date: "2026-09-07", sunrise: "2026-09-07T05:52", sunset: "2026-09-07T18:40" },
    ];
    expect(nightIntervals(missingSunset, "2026-09-06T00:00:00.000Z", "2026-09-08T00:00:00.000Z")).toEqual([]);
  });

  it("produces no segment when the closing day's sunrise is missing", () => {
    const missingSunrise: DaylightDay[] = [
      { date: "2026-09-06", sunrise: "2026-09-06T05:51", sunset: "2026-09-06T18:41" },
      { date: "2026-09-07", sunrise: null, sunset: "2026-09-07T18:40" },
    ];
    expect(nightIntervals(missingSunrise, "2026-09-06T00:00:00.000Z", "2026-09-08T00:00:00.000Z")).toEqual([]);
  });

  it("produces no segment when the closing day is entirely absent from the input", () => {
    const onlyOneDay: DaylightDay[] = [{ date: "2026-09-06", sunrise: "2026-09-06T05:51", sunset: "2026-09-06T18:41" }];
    expect(nightIntervals(onlyOneDay, "2026-09-06T00:00:00.000Z", "2026-09-08T00:00:00.000Z")).toEqual([]);
  });

  it("returns nothing for an empty day list", () => {
    expect(nightIntervals([], "2026-09-06T00:00:00.000Z", "2026-09-08T00:00:00.000Z")).toEqual([]);
  });

  it("is insensitive to the order the days are passed in", () => {
    expect(nightIntervals([...days].reverse(), "2026-09-06T00:00:00.000Z", "2026-09-08T00:00:00.000Z")).toEqual(
      nightIntervals(days, "2026-09-06T00:00:00.000Z", "2026-09-08T00:00:00.000Z"),
    );
  });

  // PLAN_UI_FIX_5 §2.4, corrected during acceptance: the original plan text
  // said "yesterday + today" was enough, reasoning that the 24h window only
  // ever crosses one full night. That is true when the window ends before
  // today's own sunset, but false the moment someone opens the dashboard in
  // the evening -- the window's end ("now") then falls inside a second,
  // still-open night (today's sunset onward) that yesterday+today's data
  // cannot close, because closing it needs *tomorrow's* sunrise. With all
  // three days supplied, both the finished night and the in-progress one
  // must render.
  it("shades both the finished night and an in-progress one when the window ends after today's sunset", () => {
    const threeDays: DaylightDay[] = [
      ...days,
      { date: "2026-09-08", sunrise: "2026-09-08T05:53", sunset: "2026-09-08T18:39" },
    ];
    const startIso = "2026-09-06T00:00:00.000Z"; // well before yesterday's sunset
    const endIso = "2026-09-07T12:00:00.000Z"; // 2026-09-07T20:00 Shanghai -- this evening, after today's 18:40 sunset
    const segments = nightIntervals(threeDays, startIso, endIso);
    expect(segments).toEqual([
      // Finished night: yesterday's sunset to today's sunrise, unclipped.
      ["2026-09-06T10:41:00.000Z", "2026-09-06T21:52:00.000Z"],
      // In-progress night: today's sunset to the window's own end -- the
      // 2026-09-08T05:53 Shanghai sunrise that would actually close it never
      // gets reached because it falls after endIso. This is exactly the
      // segment "yesterday + today" alone could never produce, because
      // closing it needs tomorrow's row.
      ["2026-09-07T10:40:00.000Z", endIso],
    ]);
  });
});

describe("isNightAtInstant", () => {
  const sunrise = "2026-09-06T21:52:00.000Z"; // 2026-09-07T05:52 Shanghai
  const sunset = "2026-09-07T10:40:00.000Z"; // 2026-09-07T18:40 Shanghai

  it("is night before sunrise and at/after sunset", () => {
    expect(isNightAtInstant("2026-09-06T21:00:00.000Z", sunrise, sunset)).toBe(true);
    expect(isNightAtInstant("2026-09-07T10:40:00.000Z", sunrise, sunset)).toBe(true);
    expect(isNightAtInstant("2026-09-07T11:00:00.000Z", sunrise, sunset)).toBe(true);
  });

  it("is day between sunrise and sunset", () => {
    expect(isNightAtInstant("2026-09-06T21:52:00.000Z", sunrise, sunset)).toBe(false);
    expect(isNightAtInstant("2026-09-07T00:00:00.000Z", sunrise, sunset)).toBe(false);
  });

  it("defaults to false (never guesses night) when either instant is missing", () => {
    expect(isNightAtInstant("2026-09-07T00:00:00.000Z", null, sunset)).toBe(false);
    expect(isNightAtInstant("2026-09-07T00:00:00.000Z", sunrise, null)).toBe(false);
    expect(isNightAtInstant("2026-09-07T00:00:00.000Z", null, null)).toBe(false);
  });
});
