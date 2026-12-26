import "server-only";

import { asIsoTimestamp, shanghaiDateForInstant } from "@/domain/time";
import { celsiusToTenthsC, kilowattHoursToWh, wattsToW } from "@/domain/units";
import { assertNotHaSentinelState } from "@/server/home-assistant/ha-sentinel-state";
import { HomeAssistantUnknownStateError } from "@/server/home-assistant/client";
import { z } from "zod";

const xiaomiStateSchema = z.object({
  entity_id: z.string().min(1),
  state: z.string(),
  last_updated: z.string(),
  attributes: z.object({
    unit_of_measurement: z.string(),
    device_class: z.string().optional(),
    state_class: z.string().optional(),
  }).passthrough(),
});

const xiaomiDailyStatisticsSchema = z.array(z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  change: z.number().finite().nonnegative(),
}).passthrough());

function readSmallInverterMissing(attributes: Record<string, unknown>): boolean {
  return attributes.small_inverter_missing === true;
}

export function parseXiaomiEnergyState(input: unknown): {
  valueWh: number;
  sourceEntityId: string;
  sourceUpdatedAt: string;
  smallInverterMissing?: boolean;
} {
  // Before the strict schema (PLAN_UI_FIX_2 §6.4): an inverter smart plug
  // going offline overnight or on a network blip is routine, and it takes
  // solar_power_now/solar_energy_today/solar_energy_month/
  // solar_power_watchdog/inverter_temperature to Home Assistant's own
  // unavailable sentinel simultaneously. xiaomiStateSchema requires
  // unit_of_measurement, and roughly half the sentinel-state entities
  // observed in production have lost that attribute entirely, so parsing
  // first would reject those with a generic ZodError before this ever ran --
  // the same misclassification already fixed on the state_grid side, now
  // closed here too.
  assertNotHaSentinelState(input);
  const state = xiaomiStateSchema.parse(input);
  if (state.attributes.unit_of_measurement !== "kWh" || state.attributes.device_class !== "energy") {
    throw new Error("Xiaomi energy mapping must identify a native kWh energy entity");
  }
  const smallInverterMissing = readSmallInverterMissing(state.attributes);
  return {
    valueWh: kilowattHoursToWh(state.state),
    sourceEntityId: state.entity_id,
    sourceUpdatedAt: asIsoTimestamp(state.last_updated),
    ...(smallInverterMissing ? { smallInverterMissing: true } : {}),
  };
}

export function parseXiaomiPowerState(input: unknown): {
  valueW: number;
  sourceEntityId: string;
  sourceUpdatedAt: string;
  smallInverterMissing?: boolean;
} {
  assertNotHaSentinelState(input);
  const state = xiaomiStateSchema.parse(input);
  if (state.attributes.unit_of_measurement !== "W" || state.attributes.device_class !== "power") {
    throw new Error("Xiaomi power mapping must identify a native W power entity");
  }
  const smallInverterMissing = readSmallInverterMissing(state.attributes);
  return {
    valueW: wattsToW(state.state),
    sourceEntityId: state.entity_id,
    sourceUpdatedAt: asIsoTimestamp(state.last_updated),
    ...(smallInverterMissing ? { smallInverterMissing: true } : {}),
  };
}

// The insulated plug carrying the inverter's 1500W+ load has been measured at
// 49-55 C. This is a genuine safety signal for an elderly household; only the
// raw value is surfaced here. No alarm threshold is invented without a
// baseline observation window.
export function parseXiaomiTemperatureState(input: unknown): {
  valueCTenths: number;
  sourceEntityId: string;
  sourceUpdatedAt: string;
} {
  assertNotHaSentinelState(input);
  const state = xiaomiStateSchema.parse(input);
  if (state.attributes.unit_of_measurement !== "°C" || state.attributes.device_class !== "temperature") {
    throw new Error("Xiaomi temperature mapping must identify a native Celsius temperature entity");
  }
  return {
    valueCTenths: celsiusToTenthsC(state.state),
    sourceEntityId: state.entity_id,
    sourceUpdatedAt: asIsoTimestamp(state.last_updated),
  };
}

const dailyHistoryStateSchema = z.object({
  entity_id: z.string().min(1),
  last_updated: z.string(),
  attributes: z.object({ power_cost_daily_history: z.string() }).passthrough(),
});

const HISTORY_PAIR = /^(\d{4}-\d{2}-\d{2})=(\d+(?:\.\d+)?)$/;

/**
 * The plug's whole daily energy series, as published by the Miot integration
 * under deploy/homeassistant/inverter-daily-history.yaml: one attribute
 * holding "YYYY-MM-DD=kWh" pairs joined by commas, oldest-to-newest as the
 * cloud returned them. Xiaomi has kept about seven months of these; Home
 * Assistant's Recorder only has what accumulated since the entity was added.
 *
 * Deliberately does NOT call assertNotHaSentinelState. That helper is right
 * everywhere else here, but the reading is in an attribute rather than in
 * `state`, and the carrier the integration chose is a button, whose state is
 * legitimately "unknown" forever. Checking it would report a healthy carrier
 * as an upstream outage on every poll. The attribute's absence carries the
 * same meaning honestly, and is raised as the same typed not-yet-known
 * failure so an offline plug is never recorded as bad data.
 */
export function parseXiaomiDailyHistoryAttribute(input: unknown): Array<{
  date: string;
  valueWh: number;
  sourceEntityId: string;
  sourceUpdatedAt: string;
}> {
  const parsed = dailyHistoryStateSchema.safeParse(input);
  if (!parsed.success) {
    throw new HomeAssistantUnknownStateError("Home Assistant has not published the inverter's daily energy history yet");
  }
  const state = parsed.data;
  const sourceUpdatedAt = asIsoTimestamp(state.last_updated);
  const byDate = new Map<string, { date: string; valueWh: number; sourceEntityId: string; sourceUpdatedAt: string }>();
  for (const pair of state.attributes.power_cost_daily_history.split(",")) {
    if (pair === "") continue;
    const match = HISTORY_PAIR.exec(pair);
    // One unparseable pair fails the whole series rather than being skipped:
    // silently dropping it would present a series with a hole in it as
    // complete, and a hole is exactly what the calendar renders as 数据缺失.
    if (!match) throw new Error("Inverter daily history contains a pair that is not YYYY-MM-DD=kWh");
    const [, date, kwh] = match as unknown as [string, string, string];
    byDate.set(date, { date, valueWh: kilowattHoursToWh(kwh), sourceEntityId: state.entity_id, sourceUpdatedAt });
  }
  return [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
}

export function parseXiaomiDailyStatistics(input: unknown, sourceEntityId: string): Array<{
  date: string;
  valueWh: number;
  sourceEntityId: string;
  sourceUpdatedAt: string;
}> {
  if (!sourceEntityId.startsWith("sensor.")) throw new Error("Xiaomi daily statistics require a sensor entity id");
  const byDate = new Map<string, { date: string; valueWh: number; sourceEntityId: string; sourceUpdatedAt: string }>();
  for (const row of xiaomiDailyStatisticsSchema.parse(input)) {
    const date = shanghaiDateForInstant(new Date(row.start));
    const valueWh = Math.round(row.change * 1_000);
    if (!Number.isSafeInteger(valueWh)) throw new Error("Xiaomi daily energy is outside the SQLite integer-safe range");
    byDate.set(date, { date, valueWh, sourceEntityId, sourceUpdatedAt: new Date(row.end).toISOString() });
  }
  return [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
}
