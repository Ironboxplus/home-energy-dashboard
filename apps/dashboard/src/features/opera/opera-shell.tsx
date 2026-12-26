"use client";

import * as React from "react";
import { MotionConfig } from "motion/react";
import { operaCatalogSchema, type OperaCatalog, type OperaCatalogItem } from "@/contracts/opera";
import { MediaSessionProvider, useMediaSessionHost } from "@/features/media/media-session-host";

/**
 * Everything the opera pages share, held in the /opera layout so moving
 * between the shelf and a performance keeps it (PLAN_GO2RTC_DATA.md §2.5):
 *
 * - the catalogue, read once from `.88` (titles, durations, progress -- a few
 *   kilobytes of JSON; Jellyfin behind it is never reached by the browser);
 * - ONE data connection to `.11` for the whole visit to /opera, over which the
 *   posters, the seek-preview tiles and the performance itself all travel.
 *   Opened as soon as the catalogue says this device may watch, so the first
 *   posters are already on their way when the shelf renders. Each screen
 *   asks for the posters it shows (the shelf its own, 换台 the one on screen
 *   and its neighbours), not the whole library: fetching all 283 at once on
 *   connect put 283 decodes on `.11` and ~10 MB on the line in front of the
 *   first frame of the performance (2026-10-07, "响应慢").
 */

export type OperaCatalogState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly catalog: OperaCatalog }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "unavailable" };

interface OperaShellValue {
  readonly catalog: OperaCatalogState;
  readonly findItem: (id: string) => { item: OperaCatalogItem; category: string } | null;
  /** Records a new resume point locally, so the shelf reflects it without a refetch. */
  readonly rememberPosition: (id: string, positionSeconds: number) => void;
  readonly reload: () => void;
}

const OperaShellContext = React.createContext<OperaShellValue | null>(null);

export function useOperaShell(): OperaShellValue {
  const value = React.useContext(OperaShellContext);
  if (!value) throw new Error("useOperaShell outside OperaShell");
  return value;
}

export const POSTER_WIDTH = 480;

export function OperaShell({ children }: { children: React.ReactNode }) {
  const [catalog, setCatalog] = React.useState<OperaCatalogState>({ kind: "loading" });
  const [attempt, setAttempt] = React.useState(0);
  const [positions, setPositions] = React.useState<Record<string, number>>({});

  React.useEffect(() => {
    let cancelled = false;
    setCatalog({ kind: "loading" });
    void (async () => {
      try {
        const response = await fetch("/api/v1/opera/catalog", { cache: "no-store" });
        if (cancelled) return;
        if (response.status === 401 || response.status === 403) {
          setCatalog({ kind: "unauthorized" });
          return;
        }
        if (!response.ok) {
          setCatalog({ kind: "unavailable" });
          return;
        }
        const parsed = operaCatalogSchema.safeParse(await response.json());
        if (!cancelled) setCatalog(parsed.success ? { kind: "ready", catalog: parsed.data } : { kind: "unavailable" });
      } catch {
        if (!cancelled) setCatalog({ kind: "unavailable" });
      }
    })();
    return () => { cancelled = true; };
  }, [attempt]);

  const media = useMediaSessionHost(catalog.kind === "ready" ? "/api/v1/opera/signal" : null);

  const merged = React.useMemo<OperaCatalogState>(() => {
    if (catalog.kind !== "ready" || Object.keys(positions).length === 0) return catalog;
    return {
      kind: "ready",
      catalog: {
        ...catalog.catalog,
        categories: catalog.catalog.categories.map((category) => ({
          ...category,
          items: category.items.map((item) => {
            const remembered = positions[item.id];
            if (remembered === undefined) return item;
            const playedPercentage = item.durationSeconds > 0 ? Math.min(100, (remembered / item.durationSeconds) * 100) : item.playedPercentage;
            return { ...item, positionSeconds: remembered, playedPercentage };
          }),
        })),
      },
    };
  }, [catalog, positions]);

  // Stable, and a no-op when the place is unchanged: a performance calls this
  // from its own teardown, which re-runs whenever this changes -- an unstable
  // or always-updating version fed itself ("Maximum update depth exceeded").
  const rememberPosition = React.useCallback((id: string, positionSeconds: number) => {
    setPositions((current) => (current[id] === positionSeconds ? current : { ...current, [id]: positionSeconds }));
  }, []);

  const value = React.useMemo<OperaShellValue>(() => ({
    catalog: merged,
    findItem: (id) => {
      if (merged.kind !== "ready") return null;
      for (const category of merged.catalog.categories) {
        const item = category.items.find((candidate) => candidate.id === id);
        if (item) return { item, category: category.name };
      }
      return null;
    },
    rememberPosition,
    reload: () => {
      setAttempt((current) => current + 1);
      media.retry();
    },
  }), [merged, media, rememberPosition]);

  return (
    <MotionConfig reducedMotion="user">
      <OperaShellContext.Provider value={value}>
        <MediaSessionProvider value={media}>{children}</MediaSessionProvider>
      </OperaShellContext.Provider>
    </MotionConfig>
  );
}

/** How far into a performance counts as "started" and how close to the end as "finished". */
export const RESUME_MIN_SECONDS = 10;
export const RESUME_TAIL_SECONDS = 15;

export function resumePoint(item: OperaCatalogItem): number | null {
  const position = item.positionSeconds;
  if (!Number.isFinite(position) || position < RESUME_MIN_SECONDS) return null;
  if (item.durationSeconds > 0 && position > item.durationSeconds - RESUME_TAIL_SECONDS) return null;
  return position;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = String(whole % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}
