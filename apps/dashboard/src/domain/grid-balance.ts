export type BalanceSeverity = "normal" | "warning";

// OVERVIEW.md core scenario #3 promises "当前余额或应交金额" on the home
// screen. Escalate to a warning color the moment there is any real owed
// amount or penalty; a null (not-yet-collected) field must never be treated
// as a positive owe.
export function balanceSeverity(historyOweCents: number | null, penaltyCents: number | null): BalanceSeverity {
  if ((historyOweCents ?? 0) > 0 || (penaltyCents ?? 0) > 0) return "warning";
  return "normal";
}
