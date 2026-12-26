import { describe, expect, it } from "vitest";
import { balanceSeverity } from "@/domain/grid-balance";

describe("grid account balance severity", () => {
  it("stays normal when there is no owe amount and no penalty", () => {
    expect(balanceSeverity(0, 0)).toBe("normal");
    expect(balanceSeverity(null, null)).toBe("normal");
  });

  it("escalates to warning when there is a history owe amount", () => {
    expect(balanceSeverity(500, 0)).toBe("warning");
  });

  it("escalates to warning when there is a penalty amount", () => {
    expect(balanceSeverity(0, 120)).toBe("warning");
  });

  it("escalates to warning when both owe and penalty are present", () => {
    expect(balanceSeverity(500, 120)).toBe("warning");
  });
});
