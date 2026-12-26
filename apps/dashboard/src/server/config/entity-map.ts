import "server-only";

import { readFileSync } from "node:fs";
import { z } from "zod";

const entityMapSchema = z.object({
  subject_id: z.string().min(1),
  entities: z.object({
    grid_daily: z.string().startsWith("sensor."),
    grid_month_usage: z.string().startsWith("sensor."),
    grid_month_charge: z.string().startsWith("sensor."),
    grid_current_month: z.string().startsWith("sensor."),
    solar_energy_today: z.string().startsWith("sensor."),
    solar_energy_month: z.string().startsWith("sensor."),
    solar_power_watchdog: z.string().startsWith("sensor.").optional(),
    solar_power_now: z.string().startsWith("sensor."),
    // Added for work package A0. All optional: the account balance, yearly
    // cumulative and temperature entities are not guaranteed to exist for
    // every deployment, and collection must degrade gracefully without them.
    grid_balance: z.string().startsWith("sensor.").optional(),
    grid_energy_year: z.string().startsWith("sensor.").optional(),
    grid_charge_year: z.string().startsWith("sensor.").optional(),
    inverter_temperature: z.string().startsWith("sensor.").optional(),
    // The entity carrying the plug's own cloud daily-energy history, added
    // 2026-09-02. Unlike every key above it this is deliberately not
    // restricted to `sensor.`: the Miot integration decides which of a
    // device's entities carries a published prop, and for this one it chose a
    // button. Pinning a domain here would only encode our guess about the
    // integration's internals. Optional, so a deployment without the
    // configuration.yaml customization keeps the Recorder-only behaviour.
    solar_daily_history: z.string().regex(/^[a-z_]+\.[a-z0-9_]+$/, "must be a Home Assistant entity id").optional(),
    // Optional campus live location entities (PLAN-2026-12-17-campus-live-location.md).
    // All optional so energy-only deployments and existing fixtures work unchanged
    // and no real device entity IDs or home coordinates ever enter Git.
    location_tracker: z.string().regex(/^(device_tracker|person)\.[a-z0-9_]+$/, "must be a device_tracker or person entity id").optional(),
    location_battery: z.string().startsWith("sensor.").optional(),
    location_battery_state: z.string().startsWith("sensor.").optional(),
    location_geocoded: z.string().startsWith("sensor.").optional(),
    location_home_zone: z.string().startsWith("zone.").optional(),
  }),
});

export type EntityMap = z.infer<typeof entityMapSchema>;

export function loadEntityMap(filePath: string): EntityMap {
  return entityMapSchema.parse(JSON.parse(readFileSync(filePath, "utf8")));
}
