export type PersistedQuality = "ok" | "estimated" | "missing" | "reset_detected";
export type FreshnessStatus = "ok" | "stale" | "missing";

export function freshnessFor(
  freshnessReferenceAt: string | null,
  persistedQuality: PersistedQuality,
  ttlMs: number,
  now: Date = new Date(),
): FreshnessStatus {
  if (!freshnessReferenceAt || persistedQuality === "missing") {
    return "missing";
  }
  if (persistedQuality !== "ok") {
    return "stale";
  }
  const referenceTime = new Date(freshnessReferenceAt).getTime();
  if (Number.isNaN(referenceTime) || now.getTime() - referenceTime > ttlMs) {
    return "stale";
  }
  return "ok";
}
