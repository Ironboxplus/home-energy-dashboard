import { describe, expect, it } from "vitest";
import { celsiusToTenthsC, tenthsCToCelsiusString } from "@/domain/units";

describe("integer tenths-of-Celsius storage", () => {
  it("round-trips the measured inverter plug temperature range (49~55 C) without float storage", () => {
    expect(celsiusToTenthsC("51.2")).toBe(512);
    expect(celsiusToTenthsC(49)).toBe(490);
    expect(tenthsCToCelsiusString(512)).toBe("51.2");
    expect(tenthsCToCelsiusString(490)).toBe("49");
  });

  it("rejects a non-decimal temperature string rather than silently coercing it", () => {
    expect(() => celsiusToTenthsC("hot")).toThrow();
  });
});
