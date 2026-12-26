import { fitLinearRegression, predictKwh } from "@/domain/solar-forecast";

export type SolarModelSample = {
  date: string;
  ghi: number;
  temperature: number | null;
  cloud: number | null;
  actual: number;
};
export type SolarPredictor = {
  method: "linear" | "ridge";
  predict: (sample: Omit<SolarModelSample, "actual">) => number | null;
  validation_samples: number;
  baseline_mae: number | null;
  candidate_mae: number | null;
};
const features = (s: Omit<SolarModelSample, "actual">) =>
  s.temperature !== null && s.cloud !== null
    ? [1, s.ghi, (s.temperature - 20) / 10, s.cloud / 100]
    : null;
function ridge(samples: SolarModelSample[], lambda: number): number[] | null {
  const rows = samples.flatMap((s) => {
    const x = features(s);
    return x ? [{ x, y: s.actual }] : [];
  });
  if (rows.length < 21) return null;
  const p = 4,
    a = Array.from({ length: p }, (_, i) =>
      Array.from({ length: p + 1 }, (_, j) =>
        j === p
          ? rows.reduce((sum, r) => sum + r.x[i]! * r.y, 0)
          : rows.reduce((sum, r) => sum + r.x[i]! * r.x[j]!, 0) +
            (i === j && i > 0 ? lambda : 0),
      ),
    );
  for (let col = 0; col < p; col++) {
    let pivot = col;
    for (let i = col + 1; i < p; i++)
      if (Math.abs(a[i]![col]!) > Math.abs(a[pivot]![col]!)) pivot = i;
    if (Math.abs(a[pivot]![col]!) < 1e-9) return null;
    [a[col], a[pivot]] = [a[pivot]!, a[col]!];
    const divisor = a[col]![col]!;
    for (let j = col; j <= p; j++) a[col]![j] = a[col]![j]! / divisor;
    for (let i = 0; i < p; i++)
      if (i !== col) {
        const factor = a[i]![col]!;
        for (let j = col; j <= p; j++)
          a[i]![j] = a[i]![j]! - factor * a[col]![j]!;
      }
  }
  return a.map((row) => row[p]!);
}
const dot = (b: number[], x: number[]) =>
  Math.max(
    0,
    b.reduce((sum, v, i) => sum + v * x[i]!, 0),
  );
export function selectSolarModel(input: SolarModelSample[]): SolarPredictor {
  const samples = [...input].sort((a, b) => a.date.localeCompare(b.date));
  const linear = fitLinearRegression(
    samples.map((s) => ({
      date: s.date,
      ghiKwhM2: s.ghi,
      measuredKwh: s.actual,
    })),
  );
  const fallback = (s: Omit<SolarModelSample, "actual">) =>
    linear ? predictKwh(linear, s.ghi) : null;
  // Fixed regularization avoids tuning on the same held-out dates used for comparison.
  const lambda = 10;
  const errors: { base: number; candidate: number }[] = [];
  for (let i = Math.max(28, samples.length - 45); i < samples.length; i++) {
    const past = samples.slice(0, i),
      test = samples[i]!,
      x = features(test);
    const base = fitLinearRegression(
        past.map((s) => ({
          date: s.date,
          ghiKwhM2: s.ghi,
          measuredKwh: s.actual,
        })),
      ),
      b = ridge(past, lambda);
    if (!base || !b || !x) continue;
    errors.push({
      base: Math.abs(predictKwh(base, test.ghi) - test.actual),
      candidate: Math.abs(dot(b, x) - test.actual),
    });
  }
  const average = (key: "base" | "candidate") =>
    errors.length
      ? errors.reduce((sum, e) => sum + e[key], 0) / errors.length
      : null;
  const baseline = average("base"),
    candidate = average("candidate"),
    b = ridge(samples, lambda);
  const wins = errors.filter((e) => e.candidate < e.base).length;
  const accepted =
    errors.length >= 20 &&
    candidate !== null &&
    baseline !== null &&
    candidate < baseline * 0.9 &&
    wins >= errors.length * 0.6 &&
    b !== null;
  return {
    method: accepted ? "ridge" : "linear",
    predict: (s) => {
      const x = features(s);
      return accepted && x ? dot(b!, x) : fallback(s);
    },
    validation_samples: errors.length,
    baseline_mae: baseline,
    candidate_mae: candidate,
  };
}
