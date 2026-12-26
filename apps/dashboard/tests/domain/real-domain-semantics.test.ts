import { describe, expect, it } from "vitest";
import capture from "../fixtures/ha-live-capture.json";
import { freshnessFor } from "@/domain/freshness";
import { shanghaiDateForInstant, asIsoTimestamp, assertShanghaiDate, assertShanghaiMonth } from "@/domain/time";
import { centsToCnyString, cnyToCents, formatScaledInteger, kilowattHoursToWh, wattsToW, whToKwhString } from "@/domain/units";
import { storageUnit } from "@/domain/energy";

describe("integer, calendar and freshness semantics using current REST-captured values", () => {
  it("preserves the real grid daily, bill and Xiaomi power values without float storage", () => {
    const lastDaily = capture.states.grid_daily.attributes.daily_history.filter((row) => row.usage !== null).at(-1)!;
    const latestNonzeroDaily = capture.states.grid_daily.attributes.daily_history.filter((row) => row.usage !== null && row.usage > 0).at(-1)!;
    const lastBill = capture.states.grid_month_usage.attributes.monthly_bill_history.at(-1)!;
    expect(kilowattHoursToWh(lastDaily.usage!)).toBe(0);
    expect(kilowattHoursToWh(latestNonzeroDaily.usage!)).toBe(4_660);
    expect(cnyToCents(lastBill.charge)).toBe(2_028);
    expect(wattsToW(capture.states.solar_power_now.state)).toBe(Number(capture.states.solar_power_now.state));
    expect(whToKwhString(4_660)).toBe("4.66");
    expect(centsToCnyString(2_028)).toBe("20.28");
    expect(formatScaledInteger(10, 3)).toBe("0.01");
    expect(storageUnit).toEqual({ wh: "wh", cents: "cents", watts: "w", celsiusTenths: "celsius_tenths" });
  });

  it("keeps a source timestamp in its Shanghai calendar day and distinguishes fresh, stale and missing", () => {
    const sourceUpdatedAt = asIsoTimestamp(capture.states.grid_daily.last_updated);
    const sourceInstant = new Date(sourceUpdatedAt);
    expect(assertShanghaiDate(capture.states.grid_daily.attributes.latest_date!)).toBe(capture.states.grid_daily.attributes.latest_date);
    expect(assertShanghaiMonth(capture.states.grid_month_usage.attributes.latest_bill_month!)).toBe(capture.states.grid_month_usage.attributes.latest_bill_month);
    expect(shanghaiDateForInstant(sourceInstant)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(freshnessFor(sourceUpdatedAt, "ok", 60_000, new Date(sourceInstant.getTime() + 1))).toBe("ok");
    expect(freshnessFor(sourceUpdatedAt, "ok", 60_000, new Date(sourceInstant.getTime() + 60_001))).toBe("stale");
    expect(freshnessFor(sourceUpdatedAt, "estimated", 60_000, sourceInstant)).toBe("stale");
    expect(freshnessFor("not-a-timestamp", "ok", 60_000, sourceInstant)).toBe("stale");
    expect(freshnessFor(null, "missing", 60_000, sourceInstant)).toBe("missing");
  });

  it("rejects invalid precision and invalid calendar strings at the domain boundary", () => {
    // These probes deliberately retain the real captured values' domains. They
    // exercise rejection only; no synthetic measurement is persisted or served.
    expect(() => kilowattHoursToWh(`${capture.states.grid_daily.state}0001`)).toThrow(/supported decimal places/);
    expect(() => wattsToW(`${capture.states.solar_power_now.state}.5`)).toThrow(/supported decimal places/);
    expect(() => kilowattHoursToWh("9007199254741")).toThrow(/integer-safe range/);
    expect(() => formatScaledInteger(Number.MAX_SAFE_INTEGER + 1, 3)).toThrow(/safe integer/);
    expect(() => assertShanghaiDate("2026-02-30")).toThrow(/Invalid Asia\/Shanghai/);
    expect(() => assertShanghaiDate("2026/08/30")).toThrow(/Expected Asia\/Shanghai/);
    expect(() => assertShanghaiMonth("2026-13")).toThrow(/Invalid Asia\/Shanghai/);
    expect(() => assertShanghaiMonth("2026/08")).toThrow(/Expected Asia\/Shanghai/);
    expect(() => asIsoTimestamp("not-a-timestamp")).toThrow(/Invalid source timestamp/);
  });
});
