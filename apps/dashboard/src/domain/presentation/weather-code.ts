// Open-Meteo's `weather_code` fields are WMO 4677/4680 weather interpretation
// codes (documented at https://open-meteo.com/en/docs under "WMO Weather
// interpretation codes"). This maps a code to a plain-language Chinese label
// and a named icon tag — never a React component, so this stays a pure
// function importable from anywhere without dragging lucide-react (or React)
// into the domain layer. The one caller that needs an actual icon component
// (solar-forecast-detail-view.tsx) owns its own tag-to-component table.
//
// PLAN_UI_FIX_3 §9.4: covers every documented WMO code range — 0/1/2/3 (clear
// through overcast), 45/48 (fog), 51-57 (drizzle), 61-67 (rain), 71-77
// (snow), 80-82 (rain showers), 85/86 (snow showers), 95/96/99
// (thunderstorm) — plus an explicit unknown-code and null fallback, never a
// silent guess.

export type WeatherIconTag =
  | "clear"
  | "partly-cloudy"
  | "cloudy"
  | "fog"
  | "drizzle"
  | "rain"
  | "snow"
  | "showers"
  | "snow-showers"
  | "thunderstorm"
  | "unknown";

export function weatherCodeToIconTag(code: number | null): WeatherIconTag {
  if (code === null) return "unknown";
  if (code === 0) return "clear";
  if (code === 1 || code === 2) return "partly-cloudy";
  if (code === 3) return "cloudy";
  if (code === 45 || code === 48) return "fog";
  if (code >= 51 && code <= 57) return "drizzle";
  if (code >= 61 && code <= 67) return "rain";
  if (code >= 71 && code <= 77) return "snow";
  if (code >= 80 && code <= 82) return "showers";
  if (code === 85 || code === 86) return "snow-showers";
  if (code === 95 || code === 96 || code === 99) return "thunderstorm";
  return "unknown";
}

const LABEL_BY_TAG: Record<WeatherIconTag, string> = {
  clear: "晴",
  "partly-cloudy": "少云",
  cloudy: "阴",
  fog: "有雾",
  drizzle: "毛毛雨",
  rain: "雨",
  snow: "雪",
  showers: "阵雨",
  "snow-showers": "阵雪",
  thunderstorm: "雷阵雨",
  unknown: "—",
};

export function weatherCodeToLabel(code: number | null): string {
  return LABEL_BY_TAG[weatherCodeToIconTag(code)];
}

// Whether a code represents any form of precipitation (drizzle/rain/snow/
// showers/thunderstorm) — used to decide whether the day-detail dialog's
// rain section and 24h rain chart have anything honest to show at all.
export function weatherCodeIsPrecipitation(code: number | null): boolean {
  const tag = weatherCodeToIconTag(code);
  return tag === "drizzle" || tag === "rain" || tag === "snow" || tag === "showers" || tag === "snow-showers" || tag === "thunderstorm";
}

// Whether a code represents fog specifically (45/48) — distinct from "any
// precipitation", used by the 能见度/雾 section.
export function weatherCodeIsFog(code: number | null): boolean {
  return weatherCodeToIconTag(code) === "fog";
}
