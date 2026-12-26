// Time-of-use (valley/flat/peak/tip, i.e. 谷/平/峰/尖) domain rules.
//
// HA's state_grid `daily_history[]` carries per-day valley/flat/peak/tip kWh
// alongside `usage`. Measured production drift between their sum and `usage`
// is 0.01 kWh (pure rounding); the tolerance below is intentionally generous
// (+/-0.05 kWh = 50 Wh) so real rounding never gets misreported as a data
// problem, while a genuine mismatch is still caught rather than silently
// accepted.
export const TOU_CONSISTENCY_TOLERANCE_WH = 50;

export type TouBreakdownWh = {
  valleyWh: number;
  flatWh: number;
  peakWh: number;
  tipWh: number;
};

export type TouConsistencyResult = {
  status: "ok" | "mismatch";
  diffWh: number;
};

export function checkTouConsistency(breakdown: TouBreakdownWh, usageWh: number): TouConsistencyResult {
  const sum = breakdown.valleyWh + breakdown.flatWh + breakdown.peakWh + breakdown.tipWh;
  const diffWh = Math.abs(sum - usageWh);
  return { status: diffWh <= TOU_CONSISTENCY_TOLERANCE_WH ? "ok" : "mismatch", diffWh };
}

export type TouAggregate = {
  totalWh: number;
  valleyWh: number;
  flatWh: number;
  peakWh: number;
  tipWh: number;
  valleyPercent: number | null;
  flatPercent: number | null;
  peakPercent: number | null;
  tipPercent: number | null;
};

export function aggregateTou(rows: TouBreakdownWh[]): TouAggregate {
  const totals = rows.reduce(
    (acc, row) => ({
      valleyWh: acc.valleyWh + row.valleyWh,
      flatWh: acc.flatWh + row.flatWh,
      peakWh: acc.peakWh + row.peakWh,
      tipWh: acc.tipWh + row.tipWh,
    }),
    { valleyWh: 0, flatWh: 0, peakWh: 0, tipWh: 0 },
  );
  const totalWh = totals.valleyWh + totals.flatWh + totals.peakWh + totals.tipWh;
  const percentOf = (part: number): number | null => (totalWh > 0 ? Math.round((part / totalWh) * 1_000) / 10 : null);
  return {
    totalWh,
    ...totals,
    valleyPercent: percentOf(totals.valleyWh),
    flatPercent: percentOf(totals.flatWh),
    peakPercent: percentOf(totals.peakWh),
    tipPercent: percentOf(totals.tipWh),
  };
}

const TOU_LABELS = { valley: "谷段", flat: "平段", peak: "峰段", tip: "尖段" } as const;
// The dominant valley segment is favorable (cheaper); peak/tip dominance is
// called out as more expensive. Flat is presented neutrally.
const TOU_FAVORABILITY: Record<keyof typeof TOU_LABELS, boolean | null> = {
  valley: true,
  flat: null,
  peak: false,
  tip: false,
};

export function describeTouConclusion(aggregate: TouAggregate): string | null {
  if (aggregate.totalWh <= 0) return null;
  const dims = (Object.keys(TOU_LABELS) as Array<keyof typeof TOU_LABELS>)
    .map((key) => ({ key, wh: aggregate[`${key}Wh`] }))
    .filter((dim) => dim.wh > 0)
    .sort((left, right) => right.wh - left.wh);
  const dominant = dims[0];
  if (!dominant) return null;
  const favorable = TOU_FAVORABILITY[dominant.key];
  const label = TOU_LABELS[dominant.key];
  if (favorable === true) return `多数用电在${label}，电价更划算`;
  if (favorable === false) return `多数用电在${label}，电价较高`;
  return `多数用电在${label}`;
}
