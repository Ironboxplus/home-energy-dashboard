import { describe, expect, it } from "vitest";
import { dotNetTicksFromUnixMillis, DOTNET_EPOCH_OFFSET_TICKS, unixMillisFromDotNetTicks } from "@/domain/camera/dotnet-ticks";

describe("dotnet-ticks", () => {
  it("maps the .NET epoch itself (0001-01-01) to Unix millisecond 0", () => {
    expect(unixMillisFromDotNetTicks(DOTNET_EPOCH_OFFSET_TICKS)).toBe(0);
  });

  it("converts a real observed fileDB.db3 value into a 2026 date, not a mangled one", () => {
    // Real value read from Media\XML\fileDB.db3 on .11 (2026-09-08). This
    // number is far past Number.MAX_SAFE_INTEGER (9.007199254740991e15), so
    // this test is the regression guard against ever routing it through a
    // plain `number` before the BigInt subtraction/division.
    const realTicks = 639_243_129_436_871_581n;
    const millis = unixMillisFromDotNetTicks(realTicks);
    const asDate = new Date(millis);
    expect(asDate.getUTCFullYear()).toBe(2026);
    expect(asDate.toISOString()).toBe("2026-09-06T17:35:43.687Z");
  });

  it("round-trips ms -> ticks -> ms for a range of real-world instants", () => {
    const samples = [0, 1, 1_000, 1_757_000_000_000, Date.now()];
    for (const ms of samples) {
      expect(unixMillisFromDotNetTicks(dotNetTicksFromUnixMillis(ms))).toBe(ms);
    }
  });

  it("throws rather than silently truncating a ticks value with no in-range millisecond form", () => {
    // Ticks value that would need a millisecond count larger than any real
    // wall-clock time this codebase should ever encounter -- proves this is
    // a checked conversion, not a bare `Number()` cast.
    const absurdTicks = DOTNET_EPOCH_OFFSET_TICKS + 10_000n * 10_000_000_000_000_000n;
    expect(() => unixMillisFromDotNetTicks(absurdTicks)).toThrow();
  });
});
