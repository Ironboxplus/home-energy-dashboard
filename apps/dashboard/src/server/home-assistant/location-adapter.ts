import "server-only";

import { z } from "zod";
import { isHaSentinelState } from "@/server/home-assistant/ha-sentinel-state";

const rawHaStateSchema = z.object({
  entity_id: z.string().min(1),
  state: z.string(),
  attributes: z.record(z.string(), z.unknown()).default({}),
  last_updated: z.string().min(1),
}).passthrough();

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeIso(raw: string): string | null {
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export type ParsedHaTrackerState = {
  readonly entityId: string;
  readonly haState: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly gpsAccuracyM: number | null;
  readonly altitudeM: number | null;
  readonly speedMps: number | null;
  readonly courseDeg: number | null;
  readonly sourceUpdatedAt: string;
};

/**
 * Parses a Home Assistant `device_tracker.*` or `person.*` state object.
 * Returns null when the entity is missing, unavailable/unknown, or carries no
 * valid WGS-84 coordinates (never fabricates 0, 0).
 */
export function parseHaTrackerState(input: unknown): ParsedHaTrackerState | null {
  const parsed = rawHaStateSchema.safeParse(input);
  if (!parsed.success) return null;
  const state = parsed.data;
  if (isHaSentinelState(state.state)) return null;
  const lat = finiteNumber(state.attributes.latitude);
  const lon = finiteNumber(state.attributes.longitude);
  if (lat === null || lon === null) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  const sourceUpdatedAt = normalizeIso(state.last_updated);
  if (!sourceUpdatedAt) return null;

  const accuracy = finiteNumber(state.attributes.gps_accuracy);
  const speed = finiteNumber(state.attributes.speed);
  const course = finiteNumber(state.attributes.course);
  return {
    entityId: state.entity_id,
    haState: state.state,
    latitude: lat,
    longitude: lon,
    gpsAccuracyM: accuracy !== null && accuracy >= 0 ? accuracy : null,
    altitudeM: finiteNumber(state.attributes.altitude),
    speedMps: speed !== null && speed >= 0 ? speed : null,
    courseDeg: course !== null && course >= 0 && course <= 360 ? course : null,
    sourceUpdatedAt,
  };
}

export function parseHaBatteryLevel(input: unknown): number | null {
  const parsed = rawHaStateSchema.safeParse(input);
  if (!parsed.success || isHaSentinelState(parsed.data.state)) return null;
  const pct = finiteNumber(parsed.data.state);
  if (pct === null) return null;
  const rounded = Math.round(pct);
  return rounded >= 0 && rounded <= 100 ? rounded : null;
}

export function parseHaBatteryState(input: unknown): string | null {
  const parsed = rawHaStateSchema.safeParse(input);
  if (!parsed.success || isHaSentinelState(parsed.data.state)) return null;
  const text = parsed.data.state.trim();
  return text.length > 0 ? text : null;
}

export function parseHaGeocodedLabel(input: unknown): string | null {
  const parsed = rawHaStateSchema.safeParse(input);
  if (!parsed.success || isHaSentinelState(parsed.data.state)) return null;
  const text = parsed.data.state.trim();
  return text.length > 0 && text.toLowerCase() !== "null" ? text : null;
}

export function parseHaZoneCoordinates(input: unknown): { latitude: number; longitude: number } | null {
  const parsed = rawHaStateSchema.safeParse(input);
  if (!parsed.success) return null;
  const lat = finiteNumber(parsed.data.attributes.latitude);
  const lon = finiteNumber(parsed.data.attributes.longitude);
  if (lat === null || lon === null) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { latitude: lat, longitude: lon };
}
