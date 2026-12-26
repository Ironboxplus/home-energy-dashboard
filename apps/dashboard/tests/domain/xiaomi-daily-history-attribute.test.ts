import { describe, expect, it } from "vitest";
import { parseXiaomiDailyHistoryAttribute } from "@/server/home-assistant/xiaomi-energy-adapter";
import { HomeAssistantUnknownStateError } from "@/server/home-assistant/client";

// The Miot integration has always polled Xiaomi's cloud for this plug's daily
// energy -- the same series the Mijia app shows -- and its built-in template
// reduced the whole thing to today+month before anyone could see it. A second
// command, added purely through the integration's own device_customizes entry
// point (deploy/homeassistant/inverter-daily-history.yaml), now publishes the
// full series as one "YYYY-MM-DD=kWh,..." attribute. Measured on the host
// 2026-09-02: 205 distinct days, 2026-02-06..2026-09-02.
function stateWith(history: string, overrides: Record<string, unknown> = {}) {
  return {
    entity_id: "button.example_inverter_plug",
    state: "unknown",
    last_updated: "2026-09-02T02:00:00.000Z",
    attributes: { power_cost_daily_history: history, ...overrides },
  };
}

describe("parseXiaomiDailyHistoryAttribute", () => {
  it("parses the published series into exact integer Wh, oldest first", () => {
    const rows = parseXiaomiDailyHistoryAttribute(stateWith("2026-02-06=1.5,2026-02-07=0.0,2026-02-08=14.75"));

    expect(rows).toEqual([
      { date: "2026-02-06", valueWh: 1_500, sourceEntityId: "button.example_inverter_plug", sourceUpdatedAt: "2026-09-02T02:00:00.000Z" },
      { date: "2026-02-07", valueWh: 0, sourceEntityId: "button.example_inverter_plug", sourceUpdatedAt: "2026-09-02T02:00:00.000Z" },
      { date: "2026-02-08", valueWh: 14_750, sourceEntityId: "button.example_inverter_plug", sourceUpdatedAt: "2026-09-02T02:00:00.000Z" },
    ]);
  });

  it("sorts oldest-first regardless of the order the cloud returned", () => {
    const rows = parseXiaomiDailyHistoryAttribute(stateWith("2026-03-02=2.0,2026-01-05=1.0,2026-02-01=3.0"));

    expect(rows.map((row) => row.date)).toEqual(["2026-01-05", "2026-02-01", "2026-03-02"]);
  });

  // A day the plug reported as genuinely zero is a real measurement and must
  // survive; a day the cloud simply has no row for must stay absent rather
  // than become a fabricated zero, exactly as on the grid side.
  it("keeps a real zero and never invents a row for an absent day", () => {
    const rows = parseXiaomiDailyHistoryAttribute(stateWith("2026-02-06=0.0,2026-02-09=2.5"));

    expect(rows.map((row) => row.date)).toEqual(["2026-02-06", "2026-02-09"]);
    expect(rows[0]!.valueWh).toBe(0);
  });

  it("rejects the attribute outright rather than silently dropping a malformed pair", () => {
    expect(() => parseXiaomiDailyHistoryAttribute(stateWith("2026-02-06=1.5,garbage,2026-02-08=2.0"))).toThrow();
    expect(() => parseXiaomiDailyHistoryAttribute(stateWith("2026-2-6=1.5"))).toThrow();
    expect(() => parseXiaomiDailyHistoryAttribute(stateWith("2026-02-06=-1.5"))).toThrow();
    expect(() => parseXiaomiDailyHistoryAttribute(stateWith("2026-02-06=abc"))).toThrow();
  });

  // The reading lives in an attribute, not in `state`, and the carrier the
  // integration picked is a button whose state is legitimately "unknown" at
  // all times. So assertNotHaSentinelState -- correct for every other parser
  // here -- must NOT be applied: it would read a perfectly healthy carrier as
  // an upstream outage on every single poll. The attribute's own absence is
  // the honest "I do not know yet" signal instead, and it is still reported
  // as the same typed failure so a plug that dropped off the network is not
  // recorded as broken data (commit b600665).
  it("does not mistake the carrier's permanently-unknown state for an outage", () => {
    expect(parseXiaomiDailyHistoryAttribute(stateWith("2026-02-06=1.5"))).toHaveLength(1);
  });

  it("reports a missing attribute as not-yet-known rather than as bad data", () => {
    for (const state of ["unknown", "unavailable", ""]) {
      expect(() => parseXiaomiDailyHistoryAttribute({
        entity_id: "button.example_inverter_plug",
        state,
        last_updated: "2026-09-02T02:00:00.000Z",
        attributes: {},
      })).toThrow(HomeAssistantUnknownStateError);
    }
  });

  it("reports a malformed attribute as bad data, not as not-yet-known", () => {
    expect(() => parseXiaomiDailyHistoryAttribute(stateWith("2026-02-06=oops"))).not.toThrow(HomeAssistantUnknownStateError);
  });

  it("returns an empty series for an empty attribute without inventing anything", () => {
    expect(parseXiaomiDailyHistoryAttribute(stateWith(""))).toEqual([]);
  });

  it("keeps the last value when the cloud repeats a date", () => {
    const rows = parseXiaomiDailyHistoryAttribute(stateWith("2026-02-06=1.0,2026-02-06=2.0"));

    expect(rows).toHaveLength(1);
    expect(rows[0]!.valueWh).toBe(2_000);
  });
});
