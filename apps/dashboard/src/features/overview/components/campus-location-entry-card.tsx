"use client";

import * as React from "react";
import Link from "next/link";
import { motion } from "motion/react";
import { ChevronRight, House, MapPin, MapPinned } from "lucide-react";
import { Card } from "@/components/ui/card";
import { campusLocationSnapshotSchema, type CampusLocationPoint } from "@/contracts/campus-location";
import { locationFreshnessStatus } from "@/domain/campus-location";
import { BatteryBadge, FreshnessBadge } from "@/features/campus/components/location-readouts";
import { useNow } from "@/features/campus/use-now";

const MotionCard = motion.create(Card);

const CURRENT_URL = "/api/v1/location/current";
const REFRESH_MS = 60_000;

type CardView =
  | { readonly kind: "loading" | "unauthorized" | "unconfigured" | "paused" | "empty" | "unavailable" }
  | { readonly kind: "current"; readonly current: CampusLocationPoint };

const STATUS_TEXT: Record<Exclude<CardView["kind"], "current">, string> = {
  loading: "正在读取位置",
  unauthorized: "等待授权",
  unconfigured: "尚未配置定位",
  paused: "已暂停位置共享",
  empty: "暂无位置记录",
  unavailable: "暂时无法读取位置",
};

/**
 * The home screen's way into /campus (PLAN-2026-12-17-campus-live-location.md
 * §2.3), the same card shape as OperaEntryCard beside it, in the campus teal.
 *
 * One small JSON read of /api/v1/location/current, refreshed once a minute
 * while the page is in front -- no SSE from the home screen, and nothing from
 * three.js: the 3D campus only ever loads on /campus itself.
 *
 * A device that is not approved gets the route's 401 and this card says
 * 等待授权 with no place, time or battery on it; tapping it still opens
 * /campus, whose access probe is what quietly registers the device.
 */
export function CampusLocationEntryCard() {
  const [view, setView] = React.useState<CardView>({ kind: "loading" });
  const now = useNow(30_000);

  React.useEffect(() => {
    let cancelled = false;
    let controller: AbortController | null = null;
    const read = async () => {
      controller?.abort();
      const own = new AbortController();
      controller = own;
      try {
        const response = await fetch(CURRENT_URL, { cache: "no-store", signal: own.signal });
        if (cancelled || own.signal.aborted) return;
        if (response.status === 401 || response.status === 403) {
          setView({ kind: "unauthorized" });
          return;
        }
        if (!response.ok) {
          setView((current) => (current.kind === "current" ? current : { kind: "unavailable" }));
          return;
        }
        const parsed = campusLocationSnapshotSchema.safeParse(await response.json().catch(() => null));
        if (cancelled || own.signal.aborted) return;
        if (!parsed.success) {
          setView({ kind: "unavailable" });
          return;
        }
        const snapshot = parsed.data;
        if (!snapshot.configured) setView({ kind: "unconfigured" });
        else if (snapshot.sharing_paused) setView({ kind: "paused" });
        else if (!snapshot.current) setView({ kind: "empty" });
        else setView({ kind: "current", current: snapshot.current });
      } catch {
        if (!cancelled && !own.signal.aborted) setView((current) => (current.kind === "current" ? current : { kind: "unavailable" }));
      }
    };
    void read();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void read();
    }, REFRESH_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void read();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      controller?.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const current = view.kind === "current" ? view.current : null;
  const statusText = view.kind === "current" ? null : STATUS_TEXT[view.kind];
  const live = current !== null && now !== null && locationFreshnessStatus(current.source_updated_at, now) === "live";
  const Icon = current?.presence === "at_home" ? House : current?.presence === "off_campus" ? MapPin : MapPinned;
  const label = current ? `威海校园位置：${current.headline}` : `威海校园：${statusText}`;

  return (
    <MotionCard
      data-testid="domain-card-campus"
      data-state={view.kind}
      whileTap={{ scale: 0.988 }}
      className="relative isolate overflow-hidden bg-[var(--campus-surface)]"
    >
      <Link
        href="/campus"
        aria-label={label}
        className="relative flex min-h-12 w-full items-center p-4 text-left outline-none focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] sm:p-5"
      >
        {/* Spacing by margins: flex `gap` is Chrome 84+, and the 荣耀 9X WebView is Chrome 74. */}
        <span aria-hidden="true" className="relative mr-4 flex size-16 shrink-0 items-center justify-center rounded-[18px] bg-[var(--campus-soft)] text-[var(--campus-ink)]">
          <Icon className="size-9" />
          {live ? (
            <span className="absolute -bottom-1 -right-1 flex size-7 items-center justify-center rounded-full bg-[var(--campus)] shadow-[var(--shadow-card)]">
              <span className="absolute inset-0 rounded-full bg-[var(--campus)] opacity-60 motion-safe:animate-ping" />
              <span className="relative size-2.5 rounded-full bg-white" />
            </span>
          ) : null}
        </span>
        <span className="mr-4 min-w-0 flex-1">
          {current ? (
            <>
              <span data-testid="campus-card-headline" className="line-clamp-2 block text-xl font-bold tracking-[-0.02em]">{current.headline}</span>
              <span className="-mb-1.5 -mr-1.5 mt-1.5 flex flex-wrap items-center">
                {now ? <FreshnessBadge sourceUpdatedAt={current.source_updated_at} now={now} className="mb-1.5 mr-1.5" /> : null}
                <BatteryBadge pct={current.battery_pct} state={current.battery_state} className="mb-1.5 mr-1.5" />
              </span>
            </>
          ) : (
            <>
              <span className="block text-xl font-bold tracking-[-0.02em]">威海校园</span>
              <span data-testid="campus-card-status" className="mt-1 block truncate text-base text-[var(--muted)]">{statusText}</span>
            </>
          )}
        </span>
        <ChevronRight className="size-5 shrink-0 text-[var(--muted)]" aria-hidden="true" />
      </Link>
    </MotionCard>
  );
}
