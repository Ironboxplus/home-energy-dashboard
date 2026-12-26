import type {
  SolarForecastCard,
  SolarForecastDetail,
} from "@/contracts/solar-forecast";

/**
 * Whether the solar-forecast surfaces may show a predicted generation figure
 * in 度, or must fall back to the honest irradiance/sunshine forecast.
 *
 * This is the UI-side reading of the domain's calibration ladder. The contract
 * carries `mode` straight from `calibrationTierFor()` — see
 * solar-forecast-presentation.ts, which sets `mode: tier` on both the card and
 * the detail and computes the same `showKwh: tier !== "conditions"` internally
 * — so this predicate is correct by construction rather than by two rules
 * happening to agree.
 *
 * It exists as one function because the home card's headline, its 3-day
 * sparkline, the detail dialog's headline and the 16-day bars must all agree
 * on the unit. They were previously three differently-named local derivations
 * (`showsKwh`, `forecastShowKwh`, `showKwh`) plus four inline
 * `mode === "conditions"` spellings; disagreement between any two of them
 * re-creates the unit-substitution defect fixed in a82188b, spread across
 * surfaces instead of within one series.
 *
 * Null-safe so the one caller holding a possibly-absent card does not need its
 * own spelling: no card means no prediction to show.
 */
export function showsPredictedKwh(
  source: { mode: SolarForecastCard["mode"] } | null | undefined,
): boolean {
  return source != null && source.mode !== "conditions";
}

/**
 * Renders "tomorrow's generation versus today's" as the plain-language phrase
 * the household actually reads: 多 N% / 少 N% / 和今天差不多.
 *
 * One definition on purpose, for the same reason as `showsPredictedKwh` above.
 * Three surfaces state this figure — the home card's primary, the detail
 * dialog's header, and the first line of the detail view — and they all
 * describe the same tomorrow, so they must round and word it identically. It
 * previously existed as two copies that had already drifted at birth: one
 * returned "—" for a null input and the other returned null, meaning the same
 * absent forecast rendered differently depending on which surface you were
 * looking at.
 *
 * Only the *formatting* is shared. The inputs legitimately differ — the card
 * uses the server-computed `radiation_delta_pct`, while the detail view
 * derives the same ratio client-side from `tomorrow.ghi_kwh_m2` and
 * `daily_forecast[0].ghi_kwh_m2` because the detail contract does not carry
 * that field. Unifying those would require a wire change; unifying the wording
 * does not.
 *
 * Returns null, never "0%" or a fabricated 0: a missing or non-positive
 * today reading means there is no ratio to state, which is a different fact
 * from "tomorrow is about the same as today". Callers render null as "—".
 * Only a real percentage that rounds to zero earns 和今天差不多.
 */
export function forecastDeltaHeadline(
  radiationDeltaPct: number | null,
): string | null {
  if (radiationDeltaPct === null) return null;
  const rounded = Math.round(radiationDeltaPct);
  if (rounded === 0) return "和今天差不多";
  return rounded > 0 ? `多 ${rounded}%` : `少 ${Math.abs(rounded)}%`;
}

// ---------------------------------------------------------------------------
// PLAN_UI_FIX_3 §10 -- "明天发电比今天 +25%" is wrong once a real regression
// exists: the household caught this from real numbers (明天10.4/今天9.3 度,
// yet the header said +25%, which was actually the *irradiance* ratio, not
// generation's). radiation_delta_pct is a real, useful number, but a label
// that says 发电 (generation) must pair with generation_delta_pct instead --
// see generationDeltaPercent's own comment in solar-forecast-presentation.ts
// for why the two numbers legitimately differ whenever the fitted
// regression's intercept is non-zero.
//
// Both functions take the same `card ?? detail` union every caller already
// holds, so the label text and the number it sits beside can never disagree
// about which quantity (发电 vs 日照) is being described -- that mismatch
// was the entire bug. Cross-file seam: dashboard-overview.tsx (owned by the
// teammate covering §1-§4/§7) calls both of these instead of a hardcoded
// string / a bare `.radiation_delta_pct` read.

type ForecastDeltaSource =
  | Pick<
      SolarForecastCard,
      "mode" | "radiation_delta_pct" | "generation_delta_pct"
    >
  | Pick<
      SolarForecastDetail,
      "mode" | "radiation_delta_pct" | "generation_delta_pct"
    >;

/**
 * "明天发电比今天" once a regression exists (measured/seasonal tier, where a
 * 度 figure is actually shown) -- otherwise "明天日照比今天", because
 * conditions-tier has no 度 figure at all and 发电 would be a claim about a
 * quantity that is not on screen. A null source (no card loaded yet) is the
 * most conservative case and gets the same honest 日照 wording.
 */
export function forecastDeltaLabel(source: ForecastDeltaSource | null): string {
  if (source !== null && source.mode !== "conditions") return "明天发电比今天";
  return "明天日照比今天";
}

/**
 * The percentage that actually matches forecastDeltaLabel's wording:
 * generation_delta_pct once a regression exists, radiation_delta_pct as the
 * conditions-tier fallback (there is no generation figure to ratio yet).
 * Feed this straight into forecastDeltaHeadline instead of reading either
 * contract field directly.
 */
export function forecastDeltaPercent(
  source: ForecastDeltaSource | null,
): number | null {
  if (source === null) return null;
  return source.mode === "conditions"
    ? source.radiation_delta_pct
    : source.generation_delta_pct;
}
