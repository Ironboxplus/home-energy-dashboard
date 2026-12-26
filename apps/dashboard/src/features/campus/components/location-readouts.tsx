import { BatteryCharging, BatteryFull, BatteryLow, BatteryMedium, Clock, LocateFixed, TriangleAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { locationFreshnessStatus } from "@/domain/campus-location";
import { accuracyLabel, batteryReadout, locationAgeLabel } from "@/features/campus/campus-ui";
import { cn } from "@/lib/cn";

// Status pills shared by the home card and the /campus header. No three.js,
// no fetch: plain readouts of fields the snapshot already carries.

const CAMPUS_BADGE = "bg-[var(--campus-soft)] text-[var(--campus-ink)]";

/**
 * Freshness is recomputed from source_updated_at against the viewer's clock,
 * not read off the snapshot: a page left open for three hours must turn amber
 * on its own, without waiting for a server push that may never come.
 */
export function FreshnessBadge({ sourceUpdatedAt, now, className }: { sourceUpdatedAt: string; now: Date; className?: string }) {
  const freshness = locationFreshnessStatus(sourceUpdatedAt, now);
  const stale = freshness === "stale";
  return (
    <Badge data-testid="campus-freshness" data-freshness={freshness} variant={stale ? "warning" : "neutral"} className={cn(!stale && CAMPUS_BADGE, className)}>
      {stale ? <TriangleAlert className="size-4" aria-hidden="true" /> : <Clock className="size-4" aria-hidden="true" />}
      <span>{locationAgeLabel(sourceUpdatedAt, freshness, now)}</span>
    </Badge>
  );
}

export function BatteryBadge({ pct, state, className }: { pct: number | null; state: string | null; className?: string }) {
  const battery = batteryReadout(pct, state);
  if (!battery) return null;
  const Icon = battery.charging ? BatteryCharging : battery.level === "full" ? BatteryFull : battery.level === "medium" ? BatteryMedium : BatteryLow;
  return (
    <Badge
      data-testid="campus-battery"
      data-charging={battery.charging ? "true" : "false"}
      variant={battery.low ? "warning" : battery.charging ? "success" : "neutral"}
      aria-label={`手机电量 ${battery.label}${battery.charging ? "，正在充电" : ""}`}
      className={className}
    >
      <Icon className="size-4" aria-hidden="true" />
      <span className="tabular-nums">{battery.label}</span>
    </Badge>
  );
}

export function AccuracyBadge({ meters, className }: { meters: number | null; className?: string }) {
  const label = accuracyLabel(meters);
  if (!label) return null;
  return (
    <Badge data-testid="campus-accuracy" variant="neutral" aria-label={`定位精度 ${label}`} className={className}>
      <LocateFixed className="size-4" aria-hidden="true" />
      <span className="tabular-nums">{label}</span>
    </Badge>
  );
}
