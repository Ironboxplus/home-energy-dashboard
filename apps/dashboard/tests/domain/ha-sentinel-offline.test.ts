import { describe, expect, it } from "vitest";
import {
  parseGridDailyState,
  parseGridMonthlyState,
  parseGridTouDaily,
} from "@/server/home-assistant/state-grid-adapter";
import {
  HomeAssistantEntityUnavailableError,
  HomeAssistantUnknownStateError,
} from "@/server/home-assistant/client";
import { parseXiaomiPowerState } from "@/server/home-assistant/xiaomi-energy-adapter";

const offlineGridState = {
  entity_id: "sensor.redacted_grid",
  state: "unavailable",
  last_updated: "2026-09-04T00:54:28.000Z",
  attributes: {
    unit_of_measurement: "kWh",
    device_class: "energy",
  },
};

describe("offline State Grid history entities", () => {
  it("distinguishes a restored zero placeholder from a live zero power reading", () => {
    const reading = {
      entity_id: "sensor.redacted_power",
      state: "0",
      last_updated: "2026-10-17T07:00:00Z",
      attributes: { unit_of_measurement: "W", device_class: "power" },
    };
    expect(parseXiaomiPowerState(reading).valueW).toBe(0);
    expect(() =>
      parseXiaomiPowerState({
        ...reading,
        attributes: { ...reading.attributes, restored: true },
      }),
    ).toThrow(HomeAssistantEntityUnavailableError);
  });
  it.each([
    ["daily", parseGridDailyState],
    ["monthly", parseGridMonthlyState],
    ["time-of-use", parseGridTouDaily],
  ] as const)(
    "classifies an unavailable %s entity as connectivity loss, not an empty history",
    (_name, parse) => {
      expect(() => parse(offlineGridState)).toThrow(
        HomeAssistantEntityUnavailableError,
      );
    },
  );

  it("keeps HA's unknown sentinel distinct from an unavailable entity", () => {
    expect(() =>
      parseGridDailyState({ ...offlineGridState, state: "unknown" }),
    ).toThrow(HomeAssistantUnknownStateError);
    expect(() =>
      parseGridDailyState({ ...offlineGridState, state: "unknown" }),
    ).not.toThrow(HomeAssistantEntityUnavailableError);
  });

  it("detects unavailable before strict attributes, matching the real HA shape", () => {
    expect(() =>
      parseGridDailyState({ ...offlineGridState, attributes: {} }),
    ).toThrow(HomeAssistantEntityUnavailableError);
  });
});
