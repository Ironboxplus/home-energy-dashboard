import { describe, expect, it } from "vitest";
import { windDirectionLabel } from "@/domain/presentation/weather-wind";

describe("windDirectionLabel", () => {
  it("returns null for a null degree reading, never a fabricated direction", () => {
    expect(windDirectionLabel(null)).toBeNull();
  });

  it.each([
    [0, "北风"],
    [45, "东北风"],
    [90, "东风"],
    [135, "东南风"],
    [180, "南风"],
    [225, "西南风"],
    [270, "西风"],
    [315, "西北风"],
    [360, "北风"],
  ])("maps %i degrees to %s", (degrees, label) => {
    expect(windDirectionLabel(degrees)).toBe(label);
  });

  it("normalises an out-of-range degree value (negative and >360)", () => {
    expect(windDirectionLabel(-90)).toBe("西风");
    expect(windDirectionLabel(405)).toBe("东北风");
  });
});
