"use client";

import * as React from "react";
import type { CampusLocationPoint, CampusLocationTrailPoint } from "@/contracts/campus-location";
import { locationFreshnessStatus, type CampusMapData } from "@/domain/campus-location";
import {
  CAMPUS_MAP_PALETTE,
  campusHeadingDeg,
  type CampusFocusCommand,
  type CampusTheme,
  type CampusZoomCommand,
  type ViewInsets,
} from "@/features/campus/campus-ui";
import { CampusMap2DEngine, type Map2DInput, type Map2DMarker } from "@/features/campus/map-2d-engine";

/** Below this speed a phone's course is noise, not a direction of travel. */
const HEADING_MIN_SPEED_MPS = 0.6;

export type CampusMap2DProps = {
  readonly map: CampusMapData;
  /** Null, or a fix outside the campus: no marker, the map is just for browsing. */
  readonly current: CampusLocationPoint | null;
  readonly trail: readonly CampusLocationTrailPoint[];
  readonly now: Date | null;
  readonly theme: CampusTheme;
  readonly insets: ViewInsets;
  readonly focusCommand: CampusFocusCommand | null;
  readonly zoomCommand: CampusZoomCommand | null;
};

/**
 * The default /campus view: the campus as a flat vector map on one <canvas>.
 * Opens instantly and holds no GPU memory beyond two screen-sized bitmaps;
 * all drawing and gesture work lives in map-2d-engine.ts.
 */
export function CampusMap2D({ map, current, trail, now, theme, insets, focusCommand, zoomCommand }: CampusMap2DProps) {
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const engineRef = React.useRef<CampusMap2DEngine | null>(null);
  // Commands issued before this map existed (say, while 3D was showing) are not replayed on mount.
  const seenFocusRef = React.useRef(focusCommand?.seq ?? 0);
  const seenZoomRef = React.useRef(zoomCommand?.seq ?? 0);

  const freshness = current ? (now ? locationFreshnessStatus(current.source_updated_at, now) : current.freshness) : null;

  const marker = React.useMemo<Map2DMarker | null>(() => {
    if (!current || !current.in_campus || !freshness) return null;
    const moving = current.course_deg !== null && current.speed_mps !== null && current.speed_mps >= HEADING_MIN_SPEED_MPS;
    return {
      x: current.campus_x,
      y: current.campus_y,
      accuracyM: current.gps_accuracy_m,
      headingDeg: moving && current.course_deg !== null ? campusHeadingDeg(current.course_deg) : null,
      freshness,
    };
  }, [current, freshness]);

  const highlight = React.useMemo(
    () => (current && current.in_campus && current.place_name ? { name: current.place_name, inside: current.inside_building } : null),
    [current],
  );

  const trailPoints = React.useMemo(() => trail.map((point) => [point.campus_x, point.campus_y] as const), [trail]);

  const input = React.useMemo<Map2DInput>(
    () => ({ map, theme, marker, highlight, trail: trailPoints, insets }),
    [map, theme, marker, highlight, trailPoints, insets],
  );

  React.useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (engineRef.current) {
      engineRef.current.setInput(input);
      return;
    }
    try {
      engineRef.current = new CampusMap2DEngine(canvas, input);
    } catch {
      canvas.dataset.state = "failed";
    }
  }, [input]);

  React.useEffect(
    () => () => {
      engineRef.current?.dispose();
      engineRef.current = null;
    },
    [],
  );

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

  return (
    <div className="absolute inset-0 overflow-hidden" style={{ backgroundColor: CAMPUS_MAP_PALETTE[theme].outside }}>
      <canvas
        ref={canvasRef}
        data-testid="campus-map-2d"
        data-state="loading"
        role="img"
        aria-label="威海校区平面地图"
        className="block h-full w-full touch-none select-none"
      />
    </div>
  );
}
