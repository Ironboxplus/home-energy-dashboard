"use client";

import * as React from "react";
import type { CampusMapData } from "@/domain/campus-location";

export const CAMPUS_MAP_URL = "/campus/hitwh-campus-map-v1.json";

export type CampusMapState =
  | { readonly status: "idle" | "loading" | "failed"; readonly data: null }
  | { readonly status: "ready"; readonly data: CampusMapData };

// One fetch per page visit: switching 2D <-> 3D, or a reconnect of the live
// stream, must not re-download the 340 KB vector map.
let pending: Promise<CampusMapData> | null = null;

function isPointList(value: unknown): boolean {
  return Array.isArray(value) && value.every((point) => Array.isArray(point) && point.length >= 2 && typeof point[0] === "number" && typeof point[1] === "number");
}

function looksLikeCampusMap(value: unknown): value is CampusMapData {
  if (!value || typeof value !== "object") return false;
  const map = value as Record<string, unknown>;
  return (
    isPointList(map.outline) &&
    Array.isArray(map.roads) &&
    Array.isArray(map.blocks) &&
    Array.isArray(map.water) &&
    Array.isArray(map.places) &&
    Array.isArray(map.landmarks) &&
    typeof map.bounds === "object" &&
    map.bounds !== null
  );
}

function loadCampusMap(): Promise<CampusMapData> {
  pending ??= fetch(CAMPUS_MAP_URL)
    .then(async (response) => {
      if (!response.ok) throw new Error(`campus map ${response.status}`);
      const body: unknown = await response.json();
      if (!looksLikeCampusMap(body)) throw new Error("campus map shape");
      return body;
    })
    .catch((error: unknown) => {
      pending = null;
      throw error;
    });
  return pending;
}

/** The static vector map, fetched only once the page knows the viewer may see the campus. */
export function useCampusMapData(enabled: boolean): CampusMapState & { readonly retry: () => void } {
  const [state, setState] = React.useState<CampusMapState>({ status: "idle", data: null });
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setState((current) => (current.status === "ready" ? current : { status: "loading", data: null }));
    loadCampusMap().then(
      (data) => {
        if (!cancelled) setState({ status: "ready", data });
      },
      () => {
        if (!cancelled) setState({ status: "failed", data: null });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [enabled, attempt]);

  const retry = React.useCallback(() => setAttempt((current) => current + 1), []);
  return React.useMemo(() => ({ ...state, retry }), [state, retry]);
}
