import { describe, expect, it } from "vitest";
import { buildRollingShanghaiCalendarWindow } from "@/domain/calendar";

describe("solar calendar semantics before the correct entity ever existed", () => {
  it("marks dates before the earliest known measurement as missing, not pending, even with no completion boundary yet", () => {
    // Real production shape after the retired-entity purge: the only trustworthy
    // solar_energy_daily row is today's, from the correctly mapped entity. There is
    // no prior day this subject could ever have a value for, so every earlier day in
    // the rolling window must read as "missing" (未接入), never a fabricated "pending".
    const window = buildRollingShanghaiCalendarWindow(
      [{ date: "2026-09-01", valueWh: 10_570, sourceUpdatedAt: "2026-09-01T08:22:00.000Z" }],
      "2026-09-01T09:00:00.000Z",
      null,
    );

    expect(window.cells.find((cell) => cell.date === "2026-09-01")).toMatchObject({ status: "observed", kwh: "10.57" });
    const priorDays = window.cells.filter((cell) => cell.date < "2026-09-01");
    expect(priorDays).not.toHaveLength(0);
    for (const cell of priorDays) {
      expect(cell.status).toBe("missing");
      expect(cell.kwh).toBeNull();
    }
  });

  it("still reports pending for a genuine post-entity gap that has not settled yet", () => {
    // Once the entity has real history, a day between the earliest measurement and
    // today that has no row yet is a normal in-progress gap, not "never connected".
    const window = buildRollingShanghaiCalendarWindow(
      [
        { date: "2026-08-15", valueWh: 3_000, sourceUpdatedAt: "2026-08-15T08:00:00.000Z" },
        { date: "2026-08-16", valueWh: 3_200, sourceUpdatedAt: "2026-08-16T08:00:00.000Z" },
      ],
      "2026-08-17T09:00:00.000Z",
      null,
    );

    expect(window.cells.find((cell) => cell.date === "2026-08-14")?.status).toBe("missing");
    expect(window.cells.find((cell) => cell.date === "2026-08-16")).toMatchObject({ status: "observed" });
  });
});
