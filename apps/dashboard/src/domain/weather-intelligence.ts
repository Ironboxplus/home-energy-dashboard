import type {
  WeatherHour,
  WeatherIntelligence,
  WeatherPreferences,
  WeatherRun,
} from "@/contracts/weather-intelligence";

export const HOUR_MS = 3_600_000;
export function mean(values: number[]): number | null {
  return values.length
    ? values.reduce((a, b) => a + b, 0) / values.length
    : null;
}
export function valid(values: (number | null)[]): number[] {
  return values.filter((v): v is number => v !== null && Number.isFinite(v));
}
const clamp = (v: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, v));

export type ModelScore = {
  model: string;
  lead_hours: number;
  samples: number;
  temperature_mae_c: number | null;
  solar_mae_kwh: number | null;
};
export function modelWeights(
  models: string[],
  scores: ModelScore[],
  lead: number,
): Record<string, number> {
  const bucket = lead < 24 ? 0 : lead < 72 ? 24 : 72;
  const selected = models.map((model) =>
    scores.find((s) => s.model === model && s.lead_hours === bucket),
  );
  // All participating models need an adequate comparable observation sample before learning weights.
  const learned = selected.every(
    (s) => s && s.samples >= 30 && s.temperature_mae_c !== null,
  );
  const weights = models.map((_, i) =>
    learned ? 1 / Math.max(0.5, selected[i]!.temperature_mae_c!) : 1,
  );
  const sum = weights.reduce((a, b) => a + b, 0);
  return Object.fromEntries(
    models.map((model, i) => [model, weights[i]! / sum]),
  );
}
export function consensus(
  runs: WeatherRun[],
  now: Date,
  scores: ModelScore[],
): WeatherIntelligence["hours"] {
  const byTime = new Map<string, { model: string; hour: WeatherHour }[]>();
  for (const run of runs) {
    if (now.getTime() - Date.parse(run.fetched_at) > 6 * HOUR_MS) continue;
    for (const hour of run.hours) {
      const ts = Date.parse(hour.time);
      if (ts < now.getTime() - HOUR_MS || ts > now.getTime() + 7 * 24 * HOUR_MS)
        continue;
      const entries = byTime.get(hour.time) ?? [];
      entries.push({ model: run.model, hour });
      byTime.set(hour.time, entries);
    }
  }
  return [...byTime.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([time, entries]) => {
      const weights = modelWeights(
        entries.map((e) => e.model),
        scores,
        (Date.parse(time) - now.getTime()) / HOUR_MS,
      );
      const weighted = (key: "temperature_c" | "rain_probability") => {
        const values = entries.filter((e) => e.hour[key] !== null);
        const mass = values.reduce((sum, e) => sum + weights[e.model]!, 0);
        return mass
          ? values.reduce(
              (sum, e) => sum + e.hour[key]! * weights[e.model]!,
              0,
            ) / mass
          : null;
      };
      const temp = valid(entries.map((e) => e.hour.temperature_c)),
        rain = valid(entries.map((e) => e.hour.rain_mm));
      return {
        time,
        temperature_c: weighted("temperature_c"),
        temperature_low_c: temp.length >= 2 ? Math.min(...temp) : null,
        temperature_high_c: temp.length >= 2 ? Math.max(...temp) : null,
        // Temperature skill is not evidence of rain-probability skill.
        rain_probability: mean(
          valid(entries.map((e) => e.hour.rain_probability)),
        ),
        rain_low_mm: rain.length >= 2 ? Math.min(...rain) : null,
        rain_high_mm: rain.length >= 2 ? Math.max(...rain) : null,
        model_count: entries.length,
        weights,
      };
    });
}
export function revisions(
  current: WeatherRun | null,
  previous: WeatherRun | null,
): WeatherIntelligence["revisions"] {
  if (!current || !previous) return [];
  const old = new Map(previous.hours.map((h) => [h.time, h]));
  return current.hours
    .filter((h) => h.time >= current.fetched_at)
    .flatMap((h) => {
      const before = old.get(h.time);
      if (!before) return [];
      const temperature_delta_c =
        h.temperature_c !== null && before.temperature_c !== null
          ? h.temperature_c - before.temperature_c
          : null;
      const rain_probability_delta =
        h.rain_probability !== null && before.rain_probability !== null
          ? h.rain_probability - before.rain_probability
          : null;
      return Math.abs(temperature_delta_c ?? 0) >= 2 ||
        Math.abs(rain_probability_delta ?? 0) >= 25
        ? [{ time: h.time, temperature_delta_c, rain_probability_delta }]
        : [];
    })
    .slice(0, 24);
}

export type SolarSystem = {
  capacity_kw: number;
  inverter_kw: number;
  temperature_coefficient: number;
  noct_c: number;
  efficiency: number;
};
export function physicalEnergy(
  hour: WeatherHour,
  system: SolarSystem,
): number | null {
  const irradiance = hour.gti_wm2;
  if (irradiance === null || hour.temperature_c === null) return null;
  const cellTemp =
    hour.temperature_c + ((system.noct_c - 20) * irradiance) / 800;
  return clamp(
    ((system.capacity_kw * irradiance) / 1000) *
      (1 + system.temperature_coefficient * (cellTemp - 25)) *
      system.efficiency,
    0,
    system.inverter_kw,
  );
}
export function solarHours(
  run: WeatherRun | null,
  system: SolarSystem | null,
  dailyPrediction: Map<string, number>,
): WeatherIntelligence["solar"]["hours"] {
  if (!run) return [];
  const dailySums = new Map<string, number>();
  // Open-Meteo radiation is the preceding-hour mean. Energy intervals start an hour before its valid timestamp.
  for (const hour of run.hours) {
    const day = new Date(Date.parse(hour.time) + 7 * HOUR_MS)
      .toISOString()
      .slice(0, 10);
    dailySums.set(
      day,
      (dailySums.get(day) ?? 0) +
        Math.max(0, hour.gti_wm2 ?? hour.ghi_wm2 ?? 0),
    );
  }
  return run.hours.map((hour) => {
    const day = new Date(Date.parse(hour.time) + 7 * HOUR_MS)
      .toISOString()
      .slice(0, 10);
    const intensity = hour.gti_wm2 ?? hour.ghi_wm2;
    const prediction = dailyPrediction.get(day);
    const energy = system
      ? physicalEnergy(hour, system)
      : prediction !== undefined &&
          intensity !== null &&
          (dailySums.get(day) ?? 0) > 0
        ? (prediction * Math.max(0, intensity)) / dailySums.get(day)!
        : null;
    return {
      time: new Date(Date.parse(hour.time) - HOUR_MS).toISOString(),
      energy_kwh: energy,
      low_kwh: null,
      high_kwh: null,
    };
  });
}

export function inQuietHours(now: Date, prefs: WeatherPreferences): boolean {
  const hour = new Date(now.getTime() + 8 * HOUR_MS).getUTCHours();
  if (prefs.quiet_start === prefs.quiet_end) return false;
  return prefs.quiet_start < prefs.quiet_end
    ? hour >= prefs.quiet_start && hour < prefs.quiet_end
    : hour >= prefs.quiet_start || hour < prefs.quiet_end;
}
