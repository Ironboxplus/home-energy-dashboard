// Converts Open-Meteo's `wind_direction_10m_dominant` (degrees, 0-360,
// meteorological convention: the direction the wind blows FROM) into the
// everyday Chinese compass word a household member already reads on a
// weather app, rather than a bearing they would have to convert themselves.
// PLAN_UI_FIX_3 §9.5's "风" section uses this for "主导风向".

const COMPASS_LABELS = [
  "北风", "东北偏北风", "东北风", "东北偏东风",
  "东风", "东南偏东风", "东南风", "东南偏南风",
  "南风", "西南偏南风", "西南风", "西南偏西风",
  "西风", "西北偏西风", "西北风", "西北偏北风",
] as const;

export function windDirectionLabel(degrees: number | null): string | null {
  if (degrees === null || !Number.isFinite(degrees)) return null;
  const normalized = ((degrees % 360) + 360) % 360;
  const index = Math.round(normalized / 22.5) % 16;
  return COMPASS_LABELS[index] ?? null;
}
