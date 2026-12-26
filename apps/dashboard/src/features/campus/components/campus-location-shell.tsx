"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import {
  ArrowLeft,
  Box,
  CirclePause,
  CirclePlay,
  Hourglass,
  House,
  LocateFixed,
  Map as MapIcon,
  MapPin,
  MapPinned,
  Minus,
  Plus,
  RefreshCw,
  ShieldOff,
} from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import type { CampusLocationPoint, CampusLocationTrailPoint } from "@/contracts/campus-location";
import { formatDistanceLabel } from "@/domain/campus-location";
import { CAMPUS_FOCUS_TARGETS, type CampusFocusCommand, type CampusFocusId, type CampusZoomCommand, type ViewInsets } from "@/features/campus/campus-ui";
import { CampusMap2D } from "@/features/campus/components/campus-map-2d";
import type { CampusScene3DProps } from "@/features/campus/components/campus-scene-3d";
import { AccuracyBadge, BatteryBadge, FreshnessBadge } from "@/features/campus/components/location-readouts";
import type { SceneFailure } from "@/features/campus/scene-3d-engine";
import { useCampusLocation, type CampusAccess, type CampusLocationHandle } from "@/features/campus/use-campus-location";
import { useCampusMapData } from "@/features/campus/use-campus-map-data";
import { useDocumentTheme, useElementHeight } from "@/features/campus/use-document-theme";
import { useNow } from "@/features/campus/use-now";
import { supportsWebGL2 } from "@/features/campus/webgl-support";
import { cn } from "@/lib/cn";

// The /campus page (PLAN-2026-12-17-campus-live-location.md §2.3 / §2.3.1).
//
// Opens on the 2D vector map: on the target phone (荣耀 9X) it is on screen
// at once and holds no GPU memory. three.js and the 3.7 MB model are fetched
// only when 3D is tapped, through this next/dynamic({ ssr: false }) import,
// and only after a WebGL 2 probe says the device can draw them.
//
// The floating header and landmark bar are solid surfaces with a border, not
// frosted glass: a backdrop blur over a live canvas re-samples the map behind
// it on every frame, which is exactly the work a Mali-G52 cannot spare.

const NO_TRAIL: readonly CampusLocationTrailPoint[] = [];
const NOTICE_MS = 6000;

function SceneChunkLoading() {
  return (
    <div className="absolute inset-0 flex items-center justify-center bg-[var(--page)] p-6">
      <div role="status" className="flex w-full max-w-xs items-center rounded-[var(--radius-card)] border border-[var(--border-strong)] bg-[var(--surface)] p-5 text-lg font-bold shadow-[var(--shadow-overlay)]">
        <Box className="mr-3 size-6 shrink-0 text-[var(--campus)]" aria-hidden="true" />
        正在加载 3D 校园
      </div>
    </div>
  );
}

/** Stands in for the 3D view when its own code could not be fetched (offline, a deploy in between). */
function SceneChunkFailed({ onFallbackTo2D }: CampusScene3DProps) {
  React.useEffect(() => onFallbackTo2D("load-failed"), [onFallbackTo2D]);
  return null;
}

const CampusScene3D = dynamic<CampusScene3DProps>(
  () =>
    import("@/features/campus/components/campus-scene-3d").then(
      (loaded) => loaded.default,
      () => SceneChunkFailed,
    ),
  { ssr: false, loading: SceneChunkLoading },
);

const FALLBACK_NOTICE: Record<SceneFailure, string> = {
  unsupported: "这台设备暂不支持 3D，继续使用平面地图",
  "context-lost": "3D 画面中断，已回到平面地图",
  "load-failed": "3D 校园没能打开，已回到平面地图",
};

export function CampusLocationShell() {
  const location = useCampusLocation();
  if (location.access !== "allowed") return <CampusGate access={location.access} onRetry={location.refresh} />;
  return <CampusMapScreen location={location} />;
}

// ---------------------------------------------------------------------------
// Not allowed (yet).

const GATE_COPY: Record<Exclude<CampusAccess, "allowed">, { readonly title: string; readonly body: string | null; readonly icon: typeof Hourglass }> = {
  checking: { title: "正在打开", body: null, icon: MapPinned },
  "awaiting-approval": { title: "等待授权", body: "已经通知家人，批准后会自动打开。", icon: Hourglass },
  revoked: { title: "这台设备已停用", body: "需要家人重新批准。", icon: ShieldOff },
  unavailable: { title: "暂时无法连接", body: null, icon: RefreshCw },
};

function CampusGate({ access, onRetry }: { access: Exclude<CampusAccess, "allowed">; onRetry: () => void }) {
  const copy = GATE_COPY[access];
  const Icon = copy.icon;
  return (
    <main data-testid="campus-gate" data-access={access} className="fixed inset-0 flex items-center justify-center overflow-y-auto bg-[var(--page)] p-5 text-[var(--foreground)]">
      <Card className="w-full max-w-sm bg-[var(--campus-surface)] p-6 text-center">
        <span aria-hidden="true" className="mx-auto flex size-16 items-center justify-center rounded-[18px] bg-[var(--campus-soft)] text-[var(--campus-ink)]">
          <Icon className="size-9" />
        </span>
        <h1 data-testid="campus-gate-title" className="mt-4 text-2xl font-bold tracking-[-0.02em]">{copy.title}</h1>
        {copy.body ? <p className="mt-2 text-lg text-[var(--muted)]">{copy.body}</p> : null}
        <div className="mt-6 flex flex-col">
          {access === "unavailable" ? (
            <Button className="mb-2 w-full" onClick={onRetry}>
              <RefreshCw className="size-5" aria-hidden="true" />
              重试
            </Button>
          ) : null}
          <Link href="/" className={cn(buttonVariants({ variant: "outline" }), "w-full")}>
            <ArrowLeft className="size-5" aria-hidden="true" />
            返回首页
          </Link>
        </div>
      </Card>
    </main>
  );
}

// ---------------------------------------------------------------------------
// The map screen.

function headlineFor(location: CampusLocationHandle, current: CampusLocationPoint | null): { readonly title: string; readonly sub: string | null } {
  const snapshot = location.snapshot;
  if (current?.in_campus) return { title: current.headline, sub: current.detail };
  if (current) return { title: "威海校园", sub: null };
  if (!snapshot) return { title: "威海校园", sub: "正在读取位置" };
  if (!snapshot.configured) return { title: "威海校园", sub: "尚未配置定位" };
  if (snapshot.sharing_paused) return { title: "威海校园", sub: "已暂停位置共享" };
  return { title: "威海校园", sub: "暂无位置记录" };
}

function CampusMapScreen({ location }: { location: CampusLocationHandle }) {
  const mapState = useCampusMapData(true);
  const theme = useDocumentTheme();
  const now = useNow(30_000);
  const [mode, setMode] = React.useState<"2d" | "3d">("2d");
  const [notice, setNotice] = React.useState<string | null>(null);
  const [focusCommand, setFocusCommand] = React.useState<CampusFocusCommand | null>(null);
  const [zoomCommand, setZoomCommand] = React.useState<CampusZoomCommand | null>(null);
  const seqRef = React.useRef(0);
  const headerRef = React.useRef<HTMLDivElement>(null);
  const footerRef = React.useRef<HTMLElement>(null);
  const headerHeight = useElementHeight(headerRef);
  const footerHeight = useElementHeight(footerRef);
  const insets = React.useMemo<ViewInsets>(() => ({ top: headerHeight, right: 0, bottom: footerHeight, left: 0 }), [headerHeight, footerHeight]);

  const snapshot = location.snapshot;
  const sharing = snapshot !== null && !snapshot.sharing_paused;
  const current = sharing ? snapshot.current : null;
  const trail = sharing ? snapshot.trail : NO_TRAIL;
  const inCampus = current?.in_campus === true;
  const { title, sub } = headlineFor(location, current);

  React.useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const focus = React.useCallback((target: CampusFocusId) => {
    seqRef.current += 1;
    setFocusCommand({ target, seq: seqRef.current });
  }, []);

  const zoom = React.useCallback((direction: 1 | -1) => {
    seqRef.current += 1;
    setZoomCommand({ direction, seq: seqRef.current });
  }, []);

  const showMode = React.useCallback((next: "2d" | "3d") => {
    if (next === "3d" && !supportsWebGL2()) {
      setNotice(FALLBACK_NOTICE.unsupported);
      return;
    }
    setNotice(null);
    setMode(next);
  }, []);

  const fallbackTo2D = React.useCallback((reason: SceneFailure) => {
    setMode("2d");
    setNotice(FALLBACK_NOTICE[reason]);
  }, []);

  const toggleSharing = React.useCallback(async () => {
    if (!snapshot?.can_manage_sharing) return;
    const ok = await location.toggleSharing(!snapshot.sharing_paused);
    if (!ok) setNotice("没能切换位置共享，请稍后再试");
  }, [location, snapshot]);

  const targets = inCampus ? CAMPUS_FOCUS_TARGETS : CAMPUS_FOCUS_TARGETS.filter((target) => target.id !== "me");

  return (
    <div data-testid="campus-page" data-mode={mode} className="fixed inset-0 overflow-hidden bg-[var(--page)] text-[var(--foreground)]">
      <div className="absolute inset-0">
        {mapState.status === "ready" ? (
          mode === "2d" ? (
            <CampusMap2D
              map={mapState.data}
              current={current}
              trail={trail}
              now={now}
              theme={theme}
              insets={insets}
              focusCommand={focusCommand}
              zoomCommand={zoomCommand}
            />
          ) : (
            <CampusScene3D
              map={mapState.data}
              current={current}
              trail={trail}
              now={now}
              focusCommand={focusCommand}
              zoomCommand={zoomCommand}
              onFallbackTo2D={fallbackTo2D}
            />
          )
        ) : (
          <div className="absolute inset-0 flex items-center justify-center p-6">
            {mapState.status === "failed" ? (
              <Card className="flex w-full max-w-xs flex-col items-center p-6 text-center">
                <p className="mb-4 text-xl font-bold">校园地图没能打开</p>
                <Button className="w-full" onClick={mapState.retry}>
                  <RefreshCw className="size-5" aria-hidden="true" />
                  重试
                </Button>
              </Card>
            ) : (
              <p role="status" className="text-lg font-semibold text-[var(--muted)]">正在打开校园地图</p>
            )}
          </div>
        )}
      </div>

      <div
        ref={headerRef}
        className="pointer-events-none absolute left-0 right-0 top-0 z-20 px-2 pb-2"
        style={{ paddingTop: "calc(env(safe-area-inset-top, 0px) + 8px)" }}
      >
        <header className="pointer-events-auto rounded-[20px] border border-[var(--border-strong)] bg-[var(--surface)] p-2 shadow-[var(--shadow-card)]">
          {/* Spacing by margins throughout: flex `gap` is Chrome 84+, and the 荣耀 9X WebView is Chrome 74. */}
          <div className="flex items-center">
            <Link href="/" aria-label="返回首页" className={cn(buttonVariants({ variant: "ghost", size: "icon" }), "mr-2")}>
              <ArrowLeft className="size-6" aria-hidden="true" />
            </Link>
            <div className="mr-2 min-w-0 flex-1">
              <h1 data-testid="campus-headline" className="line-clamp-2 text-xl font-bold leading-tight tracking-[-0.02em]">{title}</h1>
              {sub ? <p data-testid="campus-subline" className="mt-0.5 line-clamp-2 text-base leading-snug text-[var(--muted)]">{sub}</p> : null}
            </div>
            <div role="group" aria-label="地图样式" className="flex shrink-0 rounded-[var(--radius-control)] bg-[var(--surface-muted)] p-1">
              <Button
                size="sm"
                variant={mode === "2d" ? "default" : "ghost"}
                aria-pressed={mode === "2d"}
                aria-label="2D 平面地图"
                data-testid="campus-mode-2d"
                className="mr-1 min-h-11 px-3 text-base"
                onClick={() => showMode("2d")}
              >
                <MapIcon className="size-5" aria-hidden="true" />
                2D
              </Button>
              <Button
                size="sm"
                variant={mode === "3d" ? "default" : "ghost"}
                aria-pressed={mode === "3d"}
                aria-label="3D 立体实景"
                data-testid="campus-mode-3d"
                className="min-h-11 px-3 text-base"
                onClick={() => showMode("3d")}
              >
                <Box className="size-5" aria-hidden="true" />
                3D
              </Button>
            </div>
          </div>
          {current || snapshot?.can_manage_sharing ? (
            // A wrapping row: each item carries its own right/bottom margin, and the row pulls back the last line's and column's.
            <div className="-mb-1.5 -mr-1.5 mt-2 flex flex-wrap items-center px-1">
              {current && now ? <FreshnessBadge sourceUpdatedAt={current.source_updated_at} now={now} className="mb-1.5 mr-1.5" /> : null}
              {current ? <BatteryBadge pct={current.battery_pct} state={current.battery_state} className="mb-1.5 mr-1.5" /> : null}
              {current?.in_campus ? <AccuracyBadge meters={current.gps_accuracy_m} className="mb-1.5 mr-1.5" /> : null}
              {snapshot?.can_manage_sharing ? (
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="campus-sharing-toggle"
                  disabled={location.sharingBusy}
                  className="mb-1.5 ml-auto mr-1.5 min-h-11 text-base"
                  onClick={() => void toggleSharing()}
                >
                  {snapshot.sharing_paused ? <CirclePlay className="size-5" aria-hidden="true" /> : <CirclePause className="size-5" aria-hidden="true" />}
                  {snapshot.sharing_paused ? "恢复共享" : "暂停共享"}
                </Button>
              ) : null}
            </div>
          ) : null}
        </header>

        {current && !current.in_campus ? <PresenceCard current={current} /> : null}

        {notice ? (
          <p
            role="status"
            data-testid="campus-notice"
            className="pointer-events-auto mt-2 rounded-[16px] border border-[var(--border-strong)] bg-[var(--warning-soft)] px-4 py-2.5 text-base font-semibold text-[var(--warning-ink)] shadow-[var(--shadow-card)]"
          >
            {notice}
          </p>
        ) : null}
      </div>

      {mapState.status === "ready" ? (
        <div className="absolute right-2 z-10 flex flex-col" style={{ bottom: footerHeight + 12 }}>
          {inCampus ? (
            <Button variant="outline" size="icon" aria-label="回到我的位置" data-testid="campus-locate" className="mb-2 shadow-[var(--shadow-card)]" onClick={() => focus("me")}>
              <LocateFixed className="size-6 text-[var(--campus)]" aria-hidden="true" />
            </Button>
          ) : null}
          <Button variant="outline" size="icon" aria-label="放大" data-testid="campus-zoom-in" className="mb-2 shadow-[var(--shadow-card)]" onClick={() => zoom(1)}>
            <Plus className="size-6" aria-hidden="true" />
          </Button>
          <Button variant="outline" size="icon" aria-label="缩小" data-testid="campus-zoom-out" className="shadow-[var(--shadow-card)]" onClick={() => zoom(-1)}>
            <Minus className="size-6" aria-hidden="true" />
          </Button>
        </div>
      ) : null}

      <nav
        ref={footerRef}
        aria-label="校园地标"
        className="absolute bottom-0 left-0 right-0 z-20 px-2 pt-2"
        style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 8px)" }}
      >
        <div className="flex overflow-x-auto rounded-[20px] border border-[var(--border-strong)] bg-[var(--surface)] p-1.5 shadow-[var(--shadow-card)] [scrollbar-width:none]">
          {targets.map((target) => (
            <Button
              key={target.id}
              variant={target.id === "me" ? "default" : "secondary"}
              data-testid={`campus-focus-${target.id}`}
              disabled={mapState.status !== "ready"}
              className="mr-2 min-h-11 shrink-0 rounded-full px-4 text-base last:mr-0"
              onClick={() => focus(target.id)}
            >
              {target.id === "me" ? <LocateFixed className="size-5" aria-hidden="true" /> : null}
              {target.label}
            </Button>
          ))}
        </div>
      </nav>
    </div>
  );
}

function PresenceCard({ current }: { current: CampusLocationPoint }) {
  const Icon = current.presence === "at_home" ? House : MapPin;
  const distance = `距威海校区 ${formatDistanceLabel(current.campus_distance_m)}`;
  const lines = [current.detail, current.detail?.includes("距威海校区") ? null : distance].filter((line): line is string => Boolean(line));
  return (
    <section
      data-testid="campus-presence"
      data-presence={current.presence}
      className="pointer-events-auto mt-2 flex items-center rounded-[20px] border border-[var(--border-strong)] bg-[var(--campus-surface)] p-3 shadow-[var(--shadow-card)]"
    >
      <span aria-hidden="true" className="mr-3 flex size-12 shrink-0 items-center justify-center rounded-[14px] bg-[var(--campus-soft)] text-[var(--campus-ink)]">
        <Icon className="size-7" />
      </span>
      <div className="min-w-0">
        <p className="text-xl font-bold leading-tight tracking-[-0.02em]">{current.headline}</p>
        {lines.map((line) => (
          <p key={line} className="mt-0.5 text-base text-[var(--muted)]">{line}</p>
        ))}
      </div>
    </section>
  );
}
