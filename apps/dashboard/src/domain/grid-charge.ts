import { centsToCnyString, kilowattHoursToWh } from "@/domain/units";

export function deriveSettledTariffCentsPerKwh(rows: Array<{ usageKwh: number; chargeCny: number }>): number | null {
  const ratios = rows.flatMap((row) => {
    if (!Number.isFinite(row.usageKwh) || row.usageKwh <= 0 || !Number.isFinite(row.chargeCny) || row.chargeCny < 0) return [];
    return [(row.chargeCny * 100) / row.usageKwh];
  }).sort((left, right) => left - right);
  if (ratios.length < 2 || ratios.at(-1)! - ratios[0]! > 0.5) return null;
  return Math.round(ratios[Math.floor(ratios.length / 2)]!);
}

// Period-agnostic on purpose: this is energy times a rate, so it prices a
// day, a whole unsettled month (grid-presentation.ts), or any other span the
// same way. It was called estimateDailyChargeCents while a day was its only
// caller; the name is now the general one so a month's total reading
// "estimateDaily..." can't make a reader doubt which period is being priced.
export function estimateChargeCents(valueWh: number, tariffCentsPerKwh: number | null): number | null {
  if (!Number.isSafeInteger(valueWh) || valueWh < 0) throw new Error("Energy must be non-negative integer Wh");
  if (tariffCentsPerKwh === null || !Number.isSafeInteger(tariffCentsPerKwh) || tariffCentsPerKwh < 0) return null;
  return Math.round((valueWh * tariffCentsPerKwh) / 1_000);
}

export function estimateDailyCharge(kwh: string, tariffCentsPerKwh: number | null): { chargeCny: string | null; quality: "estimated" | "missing" } {
  const cents = estimateChargeCents(kilowattHoursToWh(kwh), tariffCentsPerKwh);
  return cents === null ? { chargeCny: null, quality: "missing" } : { chargeCny: centsToCnyString(cents), quality: "estimated" };
}
