import { describe, expect, it } from "vitest";
import capture from "../fixtures/ha-live-capture.json";
import {
  buildEnergyMonthCalendar,
  deriveSettledTariffCentsPerKwh,
  estimateDailyCharge,
} from "@/domain/presentation/energy-calendar-presentation";

describe("energy calendar presentation with captured household data", () => {
  it("confirms the captured August 31 zero after the upstream completed it on September 1", () => {
    const rows = capture.states.grid_daily.attributes.daily_history
      .filter((row) => row.day.startsWith("2026-08") && row.usage !== null)
      .map((row) => ({
        date: row.day,
        kwh: String(row.usage),
        chargeCny: row.charge === null ? null : String(row.charge),
        chargeQuality: row.charge === null ? "missing" as const : "ok" as const,
        sourceUpdatedAt: "2026-09-01T05:33:10.868Z",
      }));

    const result = buildEnergyMonthCalendar({
      rows,
      generatedAt: "2026-09-01T05:48:32.369Z",
      completeThrough: "2026-08-31",
      todayIsProvisional: false,
    });

    expect(result.month).toBe("2026-08");
    expect(result.cells.find((cell) => cell.date === "2026-08-31")).toMatchObject({
      status: "confirmed",
      kwh: "0",
    });
  });

  it("derives only an explicitly estimated daily charge from stable settled bills", () => {
    const monthly = capture.states.grid_month_usage.attributes.monthly_bill_history.map((row) => ({
      usageKwh: row.usage,
      chargeCny: row.charge,
    }));
    const tariff = deriveSettledTariffCentsPerKwh(monthly);
    expect(tariff).toBe(52);
    expect(estimateDailyCharge("4.66", tariff)).toEqual({ chargeCny: "2.42", quality: "estimated" });
    expect(estimateDailyCharge("0", tariff)).toEqual({ chargeCny: "0", quality: "estimated" });
  });
});
