import "server-only";

import { checkTouConsistency } from "@/domain/grid-tou";
import { deriveSettledTariffCentsPerKwh, estimateChargeCents } from "@/domain/grid-charge";
import { cnyToCents, kilowattHoursToWh } from "@/domain/units";
import { asIsoTimestamp, assertShanghaiDate, assertShanghaiMonth } from "@/domain/time";
import { assertNotHaSentinelState } from "@/server/home-assistant/ha-sentinel-state";
import { z } from "zod";

const gridDailyHistoryEntrySchema = z.object({
  day: z.string(),
  usage: z.number().nullable(),
  charge: z.number().nullable().optional(),
  valley: z.number().nullable().optional(),
  flat: z.number().nullable().optional(),
  peak: z.number().nullable().optional(),
  tip: z.number().nullable().optional(),
}).passthrough();

const stateSchema = z.object({
  entity_id: z.string().min(1),
  state: z.string(),
  last_updated: z.string(),
  attributes: z.object({
    unit_of_measurement: z.string(),
    latest_date: z.string().optional(),
    daily_history: z.array(gridDailyHistoryEntrySchema).optional(),
    latest_bill_month: z.string().optional(),
    monthly_bill_history: z.array(z.object({
      month: z.string(),
      usage: z.number(),
      charge: z.number(),
    }).passthrough()).optional(),
  }).passthrough(),
});

const gridBalanceStateSchema = z.object({
  entity_id: z.string().min(1),
  state: z.string(),
  last_updated: z.string(),
  attributes: z.object({
    unit_of_measurement: z.string(),
    account_type: z.string().optional(),
    history_owe: z.number().nullable().optional(),
    penalty: z.number().nullable().optional(),
    balance_date: z.string().nullable().optional(),
  }).passthrough(),
});

const gridYearlyStateSchema = z.object({
  entity_id: z.string().min(1),
  state: z.string(),
  last_updated: z.string(),
  attributes: z.object({
    unit_of_measurement: z.string(),
    billing_year: z.union([z.number(), z.string()]).nullable().optional(),
  }).passthrough(),
});

export type HaState = z.infer<typeof stateSchema>;

type GridDailyHistoryEntry = z.infer<typeof gridDailyHistoryEntrySchema>;

// `usage` parses as `number | null` — the schema rejects undefined, a missing
// key and NaN outright — so "not null" really does mean "a usable number".
// These are type predicates rather than plain `.filter` callbacks because
// Array.prototype.filter does not narrow the element type on its own, which
// previously forced an `entry.usage ?? 0` at the use site. That fallback was
// unreachable, but a `?? 0` sitting in an energy adapter reads as "treat an
// unknown reading as zero", which is exactly the thing that must never
// happen here. Narrowing at the filter removes the need to write it at all.
function hasUsage(entry: GridDailyHistoryEntry): entry is GridDailyHistoryEntry & { usage: number } {
  return entry.usage !== null;
}

function hasTouSegments(
  entry: GridDailyHistoryEntry,
): entry is GridDailyHistoryEntry & { usage: number; valley: number; flat: number; peak: number; tip: number } {
  return hasUsage(entry)
    && entry.valley !== null && entry.valley !== undefined
    && entry.flat !== null && entry.flat !== undefined
    && entry.peak !== null && entry.peak !== undefined
    && entry.tip !== null && entry.tip !== undefined;
}

export type ParsedGridDaily = {
  date: string;
  valueWh: number;
  chargeCents: number | null;
  chargeQuality: "ok" | "estimated" | "missing";
  sourceEntityId: string;
  sourceUpdatedAt: string;
};

export type ParsedGridMonthly = {
  month: string;
  usageWh: number;
  chargeCents: number;
  sourceEntityId: string;
  sourceUpdatedAt: string;
};

export function parseGridDailyState(input: unknown): ParsedGridDaily[] {
  assertNotHaSentinelState(input);
  const state = stateSchema.parse(input);
  if (state.attributes.unit_of_measurement !== "kWh") {
    throw new Error(`state_grid daily history must be kWh, got ${state.attributes.unit_of_measurement}`);
  }
  const sourceUpdatedAt = asIsoTimestamp(state.last_updated);
  return (state.attributes.daily_history ?? [])
    .filter(hasUsage)
    .map((entry) => ({
      date: assertShanghaiDate(entry.day),
      valueWh: kilowattHoursToWh(entry.usage),
      chargeCents: entry.charge === null || entry.charge === undefined ? null : cnyToCents(entry.charge),
      chargeQuality: entry.charge === null || entry.charge === undefined ? "missing" as const : "ok" as const,
      sourceEntityId: state.entity_id,
      sourceUpdatedAt,
    }))
    .sort((left, right) => left.date.localeCompare(right.date));
}

export function attachEstimatedGridDailyCharges(daily: ParsedGridDaily[], monthly: ParsedGridMonthly[]): ParsedGridDaily[] {
  const tariff = deriveSettledTariffCentsPerKwh(monthly.map((row) => ({ usageKwh: row.usageWh / 1_000, chargeCny: row.chargeCents / 100 })));
  return daily.map((row) => {
    if (row.chargeCents !== null) return row;
    const chargeCents = estimateChargeCents(row.valueWh, tariff);
    return { ...row, chargeCents, chargeQuality: chargeCents === null ? "missing" : "estimated" };
  });
}

export function parseGridMonthlyState(input: unknown): ParsedGridMonthly[] {
  assertNotHaSentinelState(input);
  const state = stateSchema.parse(input);
  if (state.attributes.unit_of_measurement !== "kWh") {
    throw new Error(`state_grid monthly history must be kWh, got ${state.attributes.unit_of_measurement}`);
  }
  const sourceUpdatedAt = asIsoTimestamp(state.last_updated);
  return (state.attributes.monthly_bill_history ?? []).map((entry) => ({
    month: assertShanghaiMonth(entry.month),
    usageWh: kilowattHoursToWh(entry.usage),
    chargeCents: cnyToCents(entry.charge),
    sourceEntityId: state.entity_id,
    sourceUpdatedAt,
  })).sort((left, right) => left.month.localeCompare(right.month));
}

export function parseGridCurrentMonthState(input: unknown): {
  valueWh: number;
  sourceEntityId: string;
  sourceUpdatedAt: string;
} {
  // Before the strict schema: roughly half the sentinel-state entities
  // observed in production have also lost `unit_of_measurement` entirely
  // (PLAN_UI_FIX_2 §6.4(b)), and stateSchema requires that attribute, so
  // parsing first would reject those with a generic ZodError before this
  // check ever ran.
  assertNotHaSentinelState(input);
  const state = stateSchema.parse(input);
  if (state.attributes.unit_of_measurement !== "kWh") {
    throw new Error(`state_grid current month must be kWh, got ${state.attributes.unit_of_measurement}`);
  }
  return {
    valueWh: kilowattHoursToWh(state.state),
    sourceEntityId: state.entity_id,
    sourceUpdatedAt: asIsoTimestamp(state.last_updated),
  };
}

export type ParsedGridTouDaily = {
  date: string;
  valleyWh: number;
  flatWh: number;
  peakWh: number;
  tipWh: number;
  usageWh: number;
  consistencyStatus: "ok" | "mismatch";
  diffWh: number;
  sourceEntityId: string;
  sourceUpdatedAt: string;
};

// `daily_history[].valley/flat/peak/tip` carry the real time-of-use split for
// each day, but collection previously only read `usage`. Only rows where the
// grid has actually reported all four segments are parsed; a row that has
// `usage` but still has a null segment (not yet reported by state_grid) is
// intentionally excluded rather than backfilled as a fabricated zero.
export function parseGridTouDaily(input: unknown): ParsedGridTouDaily[] {
  assertNotHaSentinelState(input);
  const state = stateSchema.parse(input);
  if (state.attributes.unit_of_measurement !== "kWh") {
    throw new Error(`state_grid daily history must be kWh, got ${state.attributes.unit_of_measurement}`);
  }
  const sourceUpdatedAt = asIsoTimestamp(state.last_updated);
  return (state.attributes.daily_history ?? [])
    .filter(hasTouSegments)
    .map((entry) => {
      const usageWh = kilowattHoursToWh(entry.usage);
      const breakdown = {
        valleyWh: kilowattHoursToWh(entry.valley),
        flatWh: kilowattHoursToWh(entry.flat),
        peakWh: kilowattHoursToWh(entry.peak),
        tipWh: kilowattHoursToWh(entry.tip),
      };
      const consistency = checkTouConsistency(breakdown, usageWh);
      return {
        date: assertShanghaiDate(entry.day),
        ...breakdown,
        usageWh,
        consistencyStatus: consistency.status,
        diffWh: consistency.diffWh,
        sourceEntityId: state.entity_id,
        sourceUpdatedAt,
      };
    })
    .sort((left, right) => left.date.localeCompare(right.date));
}

export type ParsedGridBalance = {
  balanceCents: number;
  historyOweCents: number | null;
  penaltyCents: number | null;
  balanceDate: string | null;
  accountType: string | null;
  sourceEntityId: string;
  sourceUpdatedAt: string;
};

const SHANGHAI_DATE_PREFIX = /^(\d{4}-\d{2}-\d{2})/;

export function parseGridBalanceState(input: unknown): ParsedGridBalance {
  assertNotHaSentinelState(input);
  const state = gridBalanceStateSchema.parse(input);
  if (state.attributes.unit_of_measurement !== "CNY") {
    throw new Error(`state_grid balance must be CNY, got ${state.attributes.unit_of_measurement}`);
  }
  const rawDate = state.attributes.balance_date ?? null;
  const dateMatch = rawDate ? SHANGHAI_DATE_PREFIX.exec(rawDate) : null;
  let balanceDate: string | null = null;
  if (dateMatch) {
    try { balanceDate = assertShanghaiDate(dateMatch[1]!); } catch { balanceDate = null; }
  }
  return {
    balanceCents: cnyToCents(state.state),
    historyOweCents: state.attributes.history_owe === null || state.attributes.history_owe === undefined ? null : cnyToCents(state.attributes.history_owe),
    penaltyCents: state.attributes.penalty === null || state.attributes.penalty === undefined ? null : cnyToCents(state.attributes.penalty),
    balanceDate,
    accountType: state.attributes.account_type ?? null,
    sourceEntityId: state.entity_id,
    sourceUpdatedAt: asIsoTimestamp(state.last_updated),
  };
}

export type ParsedGridYearlyEnergy = {
  valueWh: number;
  year: string | null;
  sourceEntityId: string;
  sourceUpdatedAt: string;
};

export function parseGridYearlyEnergyState(input: unknown): ParsedGridYearlyEnergy {
  assertNotHaSentinelState(input);
  const state = gridYearlyStateSchema.parse(input);
  if (state.attributes.unit_of_measurement !== "kWh") {
    throw new Error(`state_grid yearly energy must be kWh, got ${state.attributes.unit_of_measurement}`);
  }
  return {
    valueWh: kilowattHoursToWh(state.state),
    year: state.attributes.billing_year === null || state.attributes.billing_year === undefined ? null : String(state.attributes.billing_year),
    sourceEntityId: state.entity_id,
    sourceUpdatedAt: asIsoTimestamp(state.last_updated),
  };
}

export type ParsedGridYearlyCharge = {
  valueCents: number;
  year: string | null;
  sourceEntityId: string;
  sourceUpdatedAt: string;
};

export function parseGridYearlyChargeState(input: unknown): ParsedGridYearlyCharge {
  assertNotHaSentinelState(input);
  const state = gridYearlyStateSchema.parse(input);
  if (state.attributes.unit_of_measurement !== "CNY") {
    throw new Error(`state_grid yearly charge must be CNY, got ${state.attributes.unit_of_measurement}`);
  }
  return {
    valueCents: cnyToCents(state.state),
    year: state.attributes.billing_year === null || state.attributes.billing_year === undefined ? null : String(state.attributes.billing_year),
    sourceEntityId: state.entity_id,
    sourceUpdatedAt: asIsoTimestamp(state.last_updated),
  };
}
