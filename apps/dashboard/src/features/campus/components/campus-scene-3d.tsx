"use client";

import * as React from "react";
import { Box } from "lucide-react";
import type { CampusLocationPoint, CampusLocationTrailPoint } from "@/contracts/campus-location";
import { locationFreshnessStatus, type CampusMapData } from "@/domain/campus-location";
import {
  campusSunPosition,
  downloadProgressLabel,
  sceneLighting,
  type CampusFocusCommand,
  type CampusZoomCommand,
} from "@/features/campus/campus-ui";
import { CampusScene3DEngine, type Scene3DInput, type Scene3DMarker, type SceneFailure } from "@/features/campus/scene-3d-engine";

export type CampusScene3DProps = {
  readonly map: CampusMapData;
  readonly current: CampusLocationPoint | null;
  readonly trail: readonly CampusLocationTrailPoint[];
  readonly now: Date | null;
  readonly focusCommand: CampusFocusCommand | null;
  readonly zoomCommand: CampusZoomCommand | null;
  readonly onFallbackTo2D: (reason: SceneFailure) => void;
};

type LoadStatus = { readonly phase: "loading" | "decoding" | "ready"; readonly loaded: number; readonly total: number | null };

function hexColor(value: number): string {
  return `#${value.toString(16).padStart(6, "0")}`;
}

/**
 * The 3D campus. Loaded only through next/dynamic({ ssr: false }) from the
 * /campus shell when the viewer asks for 3D; everything that touches three
 * lives in scene-3d-engine.ts, which this component creates on mount and
 * disposes on unmount.
 */
export default function CampusScene3D({ map, current, trail, now, focusCommand, zoomCommand, onFallbackTo2D }: CampusScene3DProps) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const engineRef = React.useRef<CampusScene3DEngine | null>(null);
  const fallbackRef = React.useRef(onFallbackTo2D);
  const seenFocusRef = React.useRef(focusCommand?.seq ?? 0);
  const seenZoomRef = React.useRef(zoomCommand?.seq ?? 0);
  const [status, setStatus] = React.useState<LoadStatus>({ phase: "loading", loaded: 0, total: null });

  React.useEffect(() => {
    fallbackRef.current = onFallbackTo2D;
  }, [onFallbackTo2D]);

  const freshness = current ? (now ? locationFreshnessStatus(current.source_updated_at, now) : current.freshness) : null;

  const marker = React.useMemo<Scene3DMarker | null>(
    () =>
      current && current.in_campus && freshness
        ? { x: current.campus_x, y: current.campus_y, z: current.campus_z, accuracyM: current.gps_accuracy_m, freshness }
        : null,
    [current, freshness],
  );
  const trailPoints = React.useMemo(() => trail.map((point) => [point.campus_x, point.campus_y, point.campus_z] as const), [trail]);
  const input = React.useMemo<Scene3DInput>(() => ({ marker, trail: trailPoints }), [marker, trailPoints]);
  const inputRef = React.useRef(input);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const engine = new CampusScene3DEngine(container, map, {
      onProgress: (loaded, total) => setStatus((previous) => (previous.phase === "loading" ? { phase: "loading", loaded, total } : previous)),
      onDecoding: () => setStatus((previous) => (previous.phase === "ready" ? previous : { ...previous, phase: "decoding" })),
      onReady: () => setStatus((previous) => ({ ...previous, phase: "ready" })),
      onFailure: (reason) => fallbackRef.current(reason),
    });
    engineRef.current = engine;
    engine.setInput(inputRef.current);
    engine.start();
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, [map]);

  React.useEffect(() => {
    inputRef.current = input;
    engineRef.current?.setInput(input);
  }, [input]);

  React.useEffect(() => {
    if (!focusCommand || focusCommand.seq === seenFocusRef.current) return;
    seenFocusRef.current = focusCommand.seq;
    engineRef.current?.focus(focusCommand.target);
  }, [focusCommand]);

  React.useEffect(() => {
    if (!zoomCommand || zoomCommand.seq === seenZoomRef.current) return;
    seenZoomRef.current = zoomCommand.seq;
    engineRef.current?.zoom(zoomCommand.direction);
  }, [zoomCommand]);

  // The same sky the scene will clear to, so the hand-over from the loading card is seamless.
  const sky = hexColor(sceneLighting(campusSunPosition(now ?? new Date()).phase).sky);
  const percent = status.total ? Math.min(100, Math.floor((status.loaded / status.total) * 100)) : null;

  return (
    <div className="absolute inset-0 overflow-hidden" style={{ backgroundColor: sky }}>
      <div ref={containerRef} data-testid="campus-scene-3d" data-state={status.phase} className="absolute inset-0" />
      {status.phase === "ready" ? null : (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
          <div
            role="status"
            aria-live="polite"
            data-testid="campus-scene-progress"
            className="w-full max-w-xs rounded-[var(--radius-card)] border border-[var(--border-strong)] bg-[var(--surface)] p-5 text-[var(--foreground)] shadow-[var(--shadow-overlay)]"
          >
            <p className="flex items-center gap-3 text-lg font-bold">
              <Box className="size-6 shrink-0 text-[var(--campus)]" aria-hidden="true" />
              {status.phase === "decoding" ? "正在展开 3D 校园" : "正在加载 3D 校园"}
            </p>
            <div className="mt-4 h-3 overflow-hidden rounded-full bg-[var(--surface-strong)]">
              <div
                className="h-full rounded-full bg-[var(--campus)] transition-[width] duration-200"
                style={{ width: status.phase === "decoding" ? "100%" : `${percent ?? 8}%` }}
              />
            </div>
            <p className="mt-2 text-base font-semibold tabular-nums text-[var(--muted)]">
              {status.phase === "decoding" ? "马上就好" : downloadProgressLabel(status.loaded, status.total)}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
