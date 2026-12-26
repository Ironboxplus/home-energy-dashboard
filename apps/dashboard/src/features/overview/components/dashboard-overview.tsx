"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import { Dialog } from "@base-ui/react/dialog";
import { ArrowDown, ArrowUp, Thermometer, TriangleAlert, X } from "lucide-react";
import { AnimatePresence, LayoutGroup, motion, MotionConfig, useReducedMotion } from "motion/react";
import type { DashboardSnapshot } from "@/contracts/dashboard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DetailSection, SectionPlaceholder } from "@/components/ui/detail-section";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { EnergyChart } from "@/components/charts/echart";
import { cn } from "@/lib/cn";
import { AnimatedNumber } from "@/components/motion/animated-number";
import { StaggerReveal } from "@/components/motion/stagger-reveal";
import { motionTransition } from "@/components/motion/transitions";
import { nightIntervals } from "@/domain/daylight";
import { gridCardStats, presentGridCard, type GridAccountInput } from "@/domain/presentation/grid-presentation";
import { gridRefreshLabel, relativeAge, shanghaiShortDateTimeLabel } from "@/domain/presentation/time-presentation";
import { buildMiniTrendOption, buildPowerLineOption, buildPowerMiniOption } from "@/features/energy/energy-chart-options";
import { useLiveDashboard } from "@/features/realtime/use-live-dashboard";
import { CameraDailyHeadline } from "@/features/overview/components/camera-daily-headline";
import { CameraSnapshotCover } from "@/features/overview/components/camera-snapshot-cover";
import { OperaEntryCard } from "@/features/overview/components/opera-entry-card";
import { CampusLocationEntryCard } from "@/features/overview/components/campus-location-entry-card";
import { DOMAIN_SURFACE_CLASS, EnergyDomainCard, type BalanceLine, type EnergyDomainId } from "@/features/overview/components/energy-domain-card";
import { SystemStatusPill } from "@/features/overview/components/system-status-pill";
import { ThemeToggle } from "@/components/theme-toggle";
import { forecastDeltaHeadline, forecastDeltaLabel, forecastDeltaPercent, showsPredictedKwh } from "@/features/solar-forecast/forecast-mode";
import { useSolarForecastDetail } from "@/features/solar-forecast/use-solar-forecast-detail";
import { SolarForecastHeader } from "@/features/solar-forecast/solar-forecast-header";

// Detail-only code is split out of the home screen's bundle. The home screen
// went over a ~150 ms RTT link (China -> US -> China) and ~2.3 MB of JS was
// parsed before the page could react to a tap, most of it modules that only
// render inside EnergyDetailDialog (the calendar, the forecast view, the live
// camera player and the recordings timeline). They load lazily, client-only
// (the dialog is closed during SSR anyway), with a calm placeholder.
//
// One shared `import()` function per module: the lazy component and the
// prefetch below call the very same function, so they resolve to the same
// chunk and a prefetch really does warm the lazy component's load. Prefetch
// happens (i) once the page is idle after hydration and (ii) on pointerdown of
// a card, before onOpen, so the first tap is not slower than before.
const loadEnergyCalendar = () => import("@/features/energy/components/energy-calendar");
const loadSolarForecastDetailView = () => import("@/features/solar-forecast/solar-forecast-detail-view");
const loadCameraLivePreview = () => import("@/features/camera/components/camera-live-preview");
const loadCameraTimeline = () => import("@/features/camera/components/camera-timeline");
const loadCameraObservabilityBadge = () => import("@/features/camera/components/camera-observability-badge");

const detailLoading = () => <SectionPlaceholder className="h-40">正在加载…</SectionPlaceholder>;
const EnergyCalendar = dynamic(() => loadEnergyCalendar().then((module) => module.EnergyCalendar), { ssr: false, loading: detailLoading });
const SolarForecastDetailView = dynamic(() => loadSolarForecastDetailView().then((module) => module.SolarForecastDetailView), { ssr: false, loading: detailLoading });
const CameraLivePreview = dynamic(() => loadCameraLivePreview().then((module) => module.CameraLivePreview), { ssr: false, loading: detailLoading });
const CameraTimeline = dynamic(() => loadCameraTimeline().then((module) => module.CameraTimeline), { ssr: false, loading: detailLoading });
// The badge sits in the dialog's title row; it renders nothing while loading so
// the row does not jump.
const CameraObservabilityBadge = dynamic(() => loadCameraObservabilityBadge().then((module) => module.CameraObservabilityBadge), { ssr: false, loading: () => null });

const PREFETCH_BY_DOMAIN: Record<EnergyDomainId, ReadonlyArray<() => Promise<unknown>>> = {
  "state-grid": [loadEnergyCalendar],
  "solar-inverter": [loadEnergyCalendar],
  "solar-forecast": [loadSolarForecastDetailView],
  camera: [loadCameraLivePreview, loadCameraTimeline, loadCameraObservabilityBadge],
};

function prefetchDetail(id: EnergyDomainId): void {
  for (const load of PREFETCH_BY_DOMAIN[id]) load().catch(() => undefined);
}

function prefetchAllDetails(): void {
  for (const id of Object.keys(PREFETCH_BY_DOMAIN) as EnergyDomainId[]) prefetchDetail(id);
}

// PLAN_UI_FIX_4 §3: the plain balance is now the card's primary number (see
// EnergyDomainCard's primaryValue below), so this bottom slot only fires for
// a real positive 欠费/滞纳金 — showing the plain balance here too would just
// repeat the primary number. Never fabricates a value: undefined means "no
// warning line", not a hidden zero.
function balanceLineFor(account: DashboardSnapshot["account"]): BalanceLine | undefined {
  if (!account || account.severity !== "warning") return undefined;
  if (account.history_owe_cny !== null && Number(account.history_owe_cny) > 0) return { label: "欠费", valueCny: account.history_owe_cny, severity: "warning" };
  if (account.penalty_cny !== null && Number(account.penalty_cny) > 0) return { label: "滞纳金", valueCny: account.penalty_cny, severity: "warning" };
  return undefined;
}

// The account-facts remap presentGridCard's own input expects (grid-
// presentation.ts is deliberately decoupled from the wire contract's field
// names). Shared by both call sites below so the card and the detail dialog
// can never read the account through two independently-drifting mappings —
// the same "one shared definition" reasoning as forecastDeltaLabel.
function toGridAccountInput(account: DashboardSnapshot["account"]): GridAccountInput {
  return account
    ? { balanceCny: account.balance_cny, historyOweCny: account.history_owe_cny, penaltyCny: account.penalty_cny, severity: account.severity }
    : null;
}

// PLAN_UI_FIX_5 §2.4 follow-up: the one shared definition of "which night
// segments does this window's data imply" -- both the card's mini chart and
// the detail dialog's full chart call this on their own (identical, since
// EnergyDetailDialog's `snapshot` prop is literally the same `current` object
// DashboardOverview already computed `solarPoints` from) samples, so the two
// charts are structurally incapable of shading a different window from one
// another. Clipped to the window actually being plotted (the first/last
// sample's own observed_at), not a separately-computed "now".
function windowNightSegments(
  points: ReadonlyArray<{ observed_at: string }>,
  daylight: NonNullable<DashboardSnapshot["realtime"]>["daylight"],
): Array<[string, string]> {
  if (points.length < 2) return [];
  return nightIntervals(daylight ?? [], points[0]!.observed_at, points.at(-1)!.observed_at);
}

function urlDomain(): EnergyDomainId | null {
  if (typeof window === "undefined") return null;
  const detail = new URL(window.location.href).searchParams.get("detail");
  return detail === "state-grid" || detail === "solar-inverter" || detail === "solar-forecast" || detail === "camera" ? detail : null;
}

// The expanded detail panel: full-bleed on a phone, a centred rounded panel
// from `sm` up. Identical for all three domains — only the background tint
// differs, and that comes from DOMAIN_SURFACE_CLASS so the panel always
// matches the card it morphed out of.
//
// PLAN_UI_FIX_3 §7: `overflow-hidden` was the reason the sticky domain-title
// row below never actually stuck. `overflow: hidden` creates a scroll
// container of its own, and a sticky descendant positions itself relative to
// its nearest scrolling ancestor — which became this shell instead of the
// real scrolling element (Dialog.Viewport, below), and since this shell
// itself never scrolls, the sticky element's scroll travel was zero. `clip`
// keeps the same rounded-corner clipping behaviour without creating a scroll
// container, so `top-0 sticky` on the title row now resolves against
// Dialog.Viewport as intended. energy-calendar.tsx's own weekday-header
// sticky positioning hit this identical trap first; see its comment there.
const DETAIL_DIALOG_SHELL = "relative min-h-dvh overflow-clip rounded-none border border-transparent outline-none will-change-transform [backface-visibility:hidden] [transform:translateZ(0)] sm:mx-auto sm:min-h-[min(760px,calc(100dvh-2.5rem))] sm:max-w-4xl sm:rounded-[var(--radius-panel)] sm:border-[var(--border)] sm:shadow-[var(--shadow-overlay)]";

const FORECAST_FRESHNESS_LABEL: Record<"ok" | "stale" | "missing", string> = {
  ok: "预报最新",
  stale: "预报已过期",
  missing: "暂无预报",
};

function homeDate(value: string): string {
  const date = new Date(value);
  const day = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric", timeZone: "Asia/Shanghai" }).format(date);
  const weekday = new Intl.DateTimeFormat("zh-CN", { weekday: "short", timeZone: "Asia/Shanghai" }).format(date);
  return `${day} · ${weekday}`;
}

export function DashboardOverview({ snapshot, clientReleaseId }: { snapshot: DashboardSnapshot; title?: string; clientReleaseId: string }) {
  const live = useLiveDashboard(snapshot, clientReleaseId);
  // SSR and the first client render must use the same clock. Household devices can be minutes apart;
  // reading each device's Date.now() here makes freshness badges disagree during hydration.
  const [clockReady, setClockReady] = React.useState(false);
  React.useEffect(() => setClockReady(true), []);
  const presentationNow = clockReady ? new Date() : new Date(snapshot.generated_at);
  const current = live.snapshot ?? snapshot;
  const reducedMotion = useReducedMotion() ?? false;
  const [selected, setSelected] = React.useState<EnergyDomainId | null>(null);
  // Tracks whether the camera cover's own <img> actually loaded, independent
  // of the dashboard snapshot's own freshness -- the two can disagree (a
  // perfectly fresh dashboard poll with a camera that is, right now,
  // unreachable), and the recency badge below must say the true one, not
  // "刚刚" borrowed from an unrelated part of the page.
  const [cameraOk, setCameraOk] = React.useState(true);
  const gridDomain = current.domains?.find((domain) => domain.id === "state-grid");
  const solarDomain = current.domains?.find((domain) => domain.id === "solar-inverter");
  const latestGridDay = current.series.grid_daily.at(-1) ?? null;
  const grid = presentGridCard({
    generatedAt: current.generated_at,
    currentMonthKwh: gridDomain?.primary.value ?? current.summary.grid_month_kwh,
    currentMonthObservedAt: gridDomain?.primary.observed_at ?? current.freshness.state_grid.source_updated_at,
    latestDailyKwh: latestGridDay?.kwh ?? current.summary.grid_yesterday_kwh,
    latestDailyDate: latestGridDay?.date ?? null,
    // charge_cny comes along so the unsettled month can be priced at the rate
    // these settled bills actually imply, rather than a rate written down here.
    previousMonthSummaries: current.series.grid_monthly.map((row) => ({ month: row.month, kwh: row.kwh, chargeCny: row.charge_cny })),
    // Passed straight through, not re-mapped: the rows already carry the
    // { date, kwh } that GridDailyUsageInput asks for, and mapping here would
    // allocate a fresh array on every render of this component.
    previousMonthDays: current.series.grid_daily,
    account: toGridAccountInput(current.account),
  });
  const solarPoints = current.realtime?.solar_power_samples ?? [];
  const forecastCard = current.solar_forecast_card ?? null;
  const gridMini = React.useMemo(() => buildMiniTrendOption("国家用电近14天", current.series.grid_daily.slice(-14).map((row) => ({ date: row.date, value: row.kwh })), "#397f8d", reducedMotion), [current.series.grid_daily, reducedMotion]);
  // PLAN_UI_FIX_5 §2.4 follow-up: this used to run through buildMiniTrendOption
  // with a slice(-36) and an "近期" title -- both leftovers from before the
  // power window was fixed at 24h, and buildMiniTrendOption's category axis
  // has no time coordinate for night shading to anchor to in the first place
  // (see buildPowerMiniOption's own comment). The card now plots the exact
  // same window and the exact same night segments as the detail dialog below.
  const solarNightSegments = React.useMemo(
    () => windowNightSegments(solarPoints, current.realtime?.daylight),
    [solarPoints, current.realtime?.daylight],
  );
  const solarMini = React.useMemo(
    () => buildPowerMiniOption(solarPoints.map((row) => ({ observedAt: row.observed_at, valueInteger: row.value_integer })), solarNightSegments, reducedMotion),
    [solarPoints, solarNightSegments, reducedMotion],
  );
  // One series, one unit (see DailyForecastBars): predicted generation (度)
  // and irradiance (kWh/m²) never substitute for each other, because a point
  // that silently swaps quantity changes what the whole sparkline means. The
  // card is in exactly one mode, so the series is homogeneous; a day with no
  // value in that mode is a gap in the line, not a borrowed number.
  const forecastShowsKwh = showsPredictedKwh(forecastCard);
  // PLAN_UI_FIX_5 §3: starts today, not tomorrow -- the card's own primary
  // number is generation_delta_pct, tomorrow-vs-*today* (solar-forecast-
  // presentation.ts:211), so the sparkline needs today's own point in view
  // for a reader to see what that comparison is actually between.
  const forecastMini = React.useMemo(() => {
    if (!forecastCard) return null;
    const points = forecastCard.three_day_outlook.map((row) => ({
      date: row.date,
      value: forecastShowsKwh ? row.predicted_kwh : row.ghi_kwh_m2 !== null ? row.ghi_kwh_m2.toFixed(1) : null,
    }));
    return buildMiniTrendOption(forecastShowsKwh ? "今明后3天预计发电（度）" : "今明后3天日照强度（kWh/m²）", points, "#7c5cbf", reducedMotion);
  }, [forecastCard, forecastShowsKwh, reducedMotion]);
  // Refreshing on time vs how far 国网's daily data reaches -- see gridRefreshLabel.
  const gridRefresh = gridRefreshLabel([current.freshness.state_grid.source_updated_at, current.account?.source_updated_at ?? null], latestGridDay?.date ?? null, 12, presentationNow);
  const solarAge = current.freshness.xiaomi_home.status === "ok"
    ? relativeAge(solarDomain?.primary.observed_at ?? current.freshness.xiaomi_home.source_updated_at, presentationNow)
    : "数据待更新";

  React.useEffect(() => {
    const idleWindow = window as Window & { requestIdleCallback?: (callback: () => void) => number; cancelIdleCallback?: (handle: number) => void };
    if (idleWindow.requestIdleCallback) {
      const handle = idleWindow.requestIdleCallback(prefetchAllDetails);
      return () => idleWindow.cancelIdleCallback?.(handle);
    }
    const timer = window.setTimeout(prefetchAllDetails, 2000);
    return () => window.clearTimeout(timer);
  }, []);

  React.useEffect(() => {
    setSelected(urlDomain());
    const onPopState = () => setSelected(urlDomain());
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const open = React.useCallback((id: EnergyDomainId) => {
    setSelected(id);
    const url = new URL(window.location.href);
    url.searchParams.set("detail", id);
    window.history.pushState({ ...window.history.state, energyDetail: id }, "", url);
  }, []);

  const close = React.useCallback(() => {
    setSelected(null);
    if (window.history.state?.energyDetail) {
      window.history.back();
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.delete("detail");
    window.history.replaceState(window.history.state, "", url);
  }, []);

  // PLAN_UI_FIX_4 §3: three fixed rows, in the order the household asked
  // for — most-recent day, then this month, then last month (named with its
  // actual month number). "待出" (never a fabricated 0) whenever a figure
  // genuinely isn't out yet.
  //
  // Last month has one extra state between those two: 国网 has not settled the
  // bill, but every day of that month is already in grid_daily. The 度 is then
  // a sum of real daily readings, so it is printed plainly; only the money is
  // inferred (from the settled months' tariff), so only the money carries
  // "约". Writing it as one string keeps the qualifier attached to the number
  // it qualifies, which no layout change can then pull apart.
  //
  // The card's strip has three equal columns (~85 px each on a 320 px phone),
  // so the labels are the short forms: the date alone for the latest day (the
  // card is already titled 国家用电 and every value ends in 度), 本月, and the
  // month number alone for last month. grid-presentation's long labels stay
  // for any other consumer.
  const gridSecondary = gridCardStats(grid);

  return (
    <LayoutGroup id="energy-domain-morph">
      <MotionConfig reducedMotion="user">
      <main className="mx-auto min-h-dvh max-w-5xl px-3 pb-[calc(28px+env(safe-area-inset-bottom))] pt-[max(18px,env(safe-area-inset-top))] sm:px-6 sm:pt-7">
        <header className="mb-5 flex items-center justify-between gap-3 sm:mb-6">
          <div>
            <h1 className="text-[clamp(1.75rem,8vw,2.5rem)] font-bold tracking-[-0.045em]">家庭能源</h1>
            <p className="mt-1 text-base text-[var(--muted)]">{homeDate(current.generated_at)}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <SystemStatusPill live={live} snapshot={current} />
            <ThemeToggle />
          </div>
        </header>

        <section aria-label="能源概览" className="grid gap-4 lg:grid-cols-2">
          <EnergyDomainCard
            id="state-grid"
            title="国家用电"
            primaryLabel={grid.accountPrimaryLabel}
            primaryValue={grid.accountPrimaryValue}
            primaryPrefix="¥"
            primaryDecimals={2}
            unit=""
            secondaryItems={gridSecondary}
            balance={balanceLineFor(current.account)}
            recency={gridRefresh.refreshLabel}
            // "stale" here only means 国网 has not published a newer day yet,
            // which the card's first stat already dates (the 数据截至 half of
            // the label is deliberately not in this badge -- it overflowed
            // it); red is for a refresh
            // that has actually stopped, or for no data at all.
            recencyWarning={gridRefresh.overdue || current.freshness.state_grid.status === "missing"}
            chart={<EnergyChart title="国家用电近14天" option={gridMini} className="h-16" />}
            onPrefetch={() => prefetchDetail("state-grid")}
            onOpen={() => open("state-grid")}
          />
          <EnergyDomainCard
            id="solar-inverter"
            title="逆变器"
            titleBadge={<PartialInverterBadge inverter={current.inverter} />}
            primaryLabel="当前功率"
            primaryValue={solarDomain?.primary.value ?? current.summary.solar_power_w}
            unit="W"
            // 发电, not 用电: these two are the inverter's own output. The
            // label read "用电" from the start, which inverts the meaning of
            // the card — the household generates this, it does not consume it.
            secondaryItems={[
              { label: "今日发电", value: current.summary.solar_energy_today_kwh === null ? "待出" : `${current.summary.solar_energy_today_kwh}度` },
              { label: "本月发电", value: current.summary.solar_energy_month_kwh === null ? "—" : `${current.summary.solar_energy_month_kwh}度` },
            ]}
            recency={solarAge}
            recencyWarning={current.freshness.xiaomi_home.status !== "ok"}
            chart={solarPoints.length > 1 ? <EnergyChart title="逆变器近24小时功率" option={solarMini} className="h-16" /> : <div className="h-16" />}
            onPrefetch={() => prefetchDetail("solar-inverter")}
            onOpen={() => open("solar-inverter")}
          />
          {forecastCard ? (
            <EnergyDomainCard
              id="solar-forecast"
              title="太阳能发电预测"
              // PLAN_UI_FIX_3 §10: label and number must describe the same
              // quantity. forecastDeltaLabel/forecastDeltaPercent are the one
              // shared definition (forecast-mode.ts) of which quantity that
              // is at the current calibration tier — a hardcoded "发电" label
              // paired with a bare radiation_delta_pct read is exactly the
              // real bug this replaces (10.4 vs 9.3 度 was not a +25% change;
              // that was the irradiance ratio, not generation's).
              primaryLabel={forecastDeltaLabel(forecastCard)}
              primaryValue={forecastDeltaHeadline(forecastDeltaPercent(forecastCard))}
              unit=""
              secondaryItems={[
                ...(forecastShowsKwh && forecastCard.predicted_kwh !== null ? [{ label: "预计", value: `${forecastCard.predicted_kwh}度` }] : []),
                // The condition is the value; the long 日照 part goes on the
                // note line so the value never has to wrap.
                { label: "明天天气", value: forecastCard.condition_label, note: forecastCard.sunshine_hours !== null ? `日照${forecastCard.sunshine_hours.toFixed(1)}小时` : undefined },
              ]}
              recency={FORECAST_FRESHNESS_LABEL[forecastCard.freshness_status]}
              recencyWarning={forecastCard.freshness_status !== "ok"}
              chart={forecastMini ? <EnergyChart title={forecastShowsKwh ? "今明后3天预计发电（度）" : "今明后3天日照强度（kWh/m²）"} option={forecastMini} className="h-16" /> : <div className="h-16" />}
              onPrefetch={() => prefetchDetail("solar-forecast")}
            onOpen={() => open("solar-forecast")}
            />
          ) : null}
          {/* PLAN_CAMERA.md §4: static snapshot only, never a video stream —
              the home screen must not open any RTSP/WebSocket session just
              because it's on screen. Live preview (④a/④b) is a detail-view-
              only feature that does not exist in this component at all.
              PLAN_CAMERA.md §5.1's "卡片正文一句话" sits below the snapshot:
              CameraDailyHeadline runs its own independent, requireCameraAccess
              -gated read (use-camera-daily-headline.ts) and is not part of
              CameraSnapshotCover -- one component per concern, composed here,
              same as the rest of this card. */}
          <EnergyDomainCard
            id="camera"
            title="家里摄像头"
            recency={cameraOk ? relativeAge(current.generated_at, presentationNow) : "摄像头离线"}
            recencyWarning={!cameraOk}
            cover={
              <div className="space-y-2">
                <CameraSnapshotCover cacheBust={current.generated_at} onStatusChange={setCameraOk} />
                <CameraDailyHeadline refreshKey={current.generated_at} />
              </div>
            }
            onPrefetch={() => prefetchDetail("camera")}
            onOpen={() => open("camera")}
          />
          <OperaEntryCard />
          <CampusLocationEntryCard />
        </section>
      </main>

      <EnergyDetailDialog open={selected} snapshot={current} reducedMotion={reducedMotion} onClose={close} />
      </MotionConfig>
    </LayoutGroup>
  );
}

function EnergyDetailDialog({ open, snapshot, reducedMotion, onClose }: { open: EnergyDomainId | null; snapshot: DashboardSnapshot; reducedMotion: boolean; onClose: () => void }) {
  const [cameraManagementTarget, setCameraManagementTarget] = React.useState<HTMLDivElement | null>(null);
  const [contentReady, setContentReady] = React.useState(reducedMotion);
  const solarPoints = snapshot.realtime?.solar_power_samples ?? [];
  const gridDomain = snapshot.domains?.find((domain) => domain.id === "state-grid");
  const solarDomain = snapshot.domains?.find((domain) => domain.id === "solar-inverter");
  const forecastCard = snapshot.solar_forecast_card ?? null;
  const latestGridDay = snapshot.series.grid_daily.at(-1) ?? null;
  const grid = presentGridCard({
    generatedAt: snapshot.generated_at,
    currentMonthKwh: gridDomain?.primary.value ?? snapshot.summary.grid_month_kwh,
    currentMonthObservedAt: gridDomain?.primary.observed_at ?? snapshot.freshness.state_grid.source_updated_at,
    latestDailyKwh: latestGridDay?.kwh ?? snapshot.summary.grid_yesterday_kwh,
    latestDailyDate: latestGridDay?.date ?? null,
    // charge_cny comes along so the unsettled month can be priced at the rate
    // these settled bills actually imply, rather than a rate written down here.
    previousMonthSummaries: snapshot.series.grid_monthly.map((row) => ({ month: row.month, kwh: row.kwh, chargeCny: row.charge_cny })),
    // Passed straight through, not re-mapped: the rows already carry the
    // { date, kwh } that GridDailyUsageInput asks for, and mapping here would
    // allocate a fresh array on every render of this component.
    previousMonthDays: snapshot.series.grid_daily,
    account: toGridAccountInput(snapshot.account),
  });
  // windowNightSegments is the one shared definition with the overview
  // card's own solarMini above -- same function, same inputs (this
  // component's `snapshot` prop is the same object DashboardOverview already
  // read `solarPoints` from), so the two charts cannot shade a different
  // window from one another.
  const nightSegments = React.useMemo(
    () => windowNightSegments(solarPoints, snapshot.realtime?.daylight),
    [solarPoints, snapshot.realtime?.daylight],
  );
  const powerOption = React.useMemo(
    () => buildPowerLineOption(solarPoints.map((sample) => ({ observedAt: sample.observed_at, valueInteger: sample.value_integer })), reducedMotion, nightSegments),
    [solarPoints, reducedMotion, nightSegments],
  );
  // PLAN_UI_FIX_5 §2.3: the window is now fixed at 24 hours (power-window.ts),
  // so the heading is a constant statement rather than a span computed from
  // whatever the samples happened to cover -- see time-presentation.ts's
  // former powerWindowLabel, which this replaces. Below two samples there is
  // still nothing to honestly call a 24h chart, so the unqualified "功率变化"
  // fallback is kept.
  const powerWindowTitle = solarPoints.length >= 2 ? "近24小时的功率" : "功率变化";
  // PLAN_UI_FIX_2.MD §3: these two used to be plain `.map()` calls, producing
  // a brand-new array on every render of this dialog — including a render
  // triggered purely by an SSE snapshot update to some *other* field. A fresh
  // array broke referential equality on EnergyCalendar's own `timeline`
  // useMemo, cascading into a full calendar remount (replayed cell-reveal
  // animation) every time real-time data ticked, not just when the grid/solar
  // series itself actually changed.
  const gridRows = React.useMemo(
    () => snapshot.series.grid_daily.map((row) => ({ date: row.date, kwh: row.kwh, chargeCny: row.charge_cny, chargeQuality: row.charge_quality, sourceUpdatedAt: row.source_updated_at })),
    [snapshot.series.grid_daily],
  );
  const solarRows = React.useMemo(
    () => snapshot.series.solar_daily.map((row) => ({ date: row.date, kwh: row.kwh, sourceUpdatedAt: row.source_updated_at })),
    [snapshot.series.solar_daily],
  );
  // Earlier settled months predate daily collection and only exist as
  // grid_monthly aggregates — the "monthly totals" data-density layer. Every
  // settled month is handed over, including ones that also have daily rows:
  // buildMonthlyTimeline still renders such a month once, as a daily block,
  // but it needs the bill to fall back on when the month's own day cells
  // carry no charge (July 2026 — see monthChargeCny). Filtering here instead
  // discarded a charge we already knew and printed "—" for it.
  const dailyGridMonths = React.useMemo(() => new Set(snapshot.series.grid_daily.map((row) => row.date.slice(0, 7))), [snapshot.series.grid_daily]);
  const gridMonthlySummaries = React.useMemo(
    () => snapshot.series.grid_monthly.map((row) => ({ month: row.month, kwh: row.kwh, chargeCny: row.charge_cny })),
    [snapshot.series.grid_monthly],
  );
  // PLAN_UI_FIX_2.MD §4: the inverter calendar is told to cover the same
  // daily-detail months the grid calendar has, so a month the inverter
  // genuinely has no data for (the real gap documented in PLAN_UI_FIX_2.MD
  // §6) still renders as an honest 未接入 month instead of silently
  // vanishing from the timeline.
  const inverterMonthRange = React.useMemo(() => Array.from(dailyGridMonths), [dailyGridMonths]);
  const isGrid = open === "state-grid";
  const isForecast = open === "solar-forecast";
  const isCamera = open === "camera";
  // The lean solar_forecast_card is already embedded in the snapshot (no
  // fetch wait) for the header headline; the rich 16-day/hourly/backtest
  // payload behind /api/v1/solar/forecast is fetched only once this domain's
  // dialog is actually open.
  const { detail: forecastDetail, error: forecastError } = useSolarForecastDetail(isForecast);
  const title = isGrid ? "国家用电" : isForecast ? "太阳能发电预测" : isCamera ? "家里摄像头" : "逆变器";
  // The forecast domain's header is SolarForecastHeader (PLAN_UI_FIX_2 §5),
  // which derives every one of its figures itself. This branch deliberately
  // no longer computes a forecast `primary`: the delta headline used to be
  // assembled here *and* again inside the detail view's TomorrowSummary, from
  // two independently-timed reads, which is how the same dialog came to show
  // "少 3%" twice with no guarantee the two agreed.
  //
  // PLAN_UI_FIX_4 §3: the grid branch's headline is account.balance_cny — the
  // exact same accountPrimaryLabel/accountPrimaryValue the card itself reads
  // from presentGridCard, so the two ends of the shared-layout morph are
  // always the same number, never one balance and one month-cumulative.
  const primary = isGrid ? grid.accountPrimaryValue : isCamera ? null : solarDomain?.primary.value ?? snapshot.summary.solar_power_w;
  // PLAN_UI_FIX_4 §4: the inverter branch used to have no label here because
  // the title directly above already said "逆变器功率", and repeating "当前
  // 功率" was the same redundancy class as §5's forecast-header duplication.
  // The title is now the plain "逆变器" (see `title` above) — that reason is
  // gone, so an unlabelled W figure would have nothing captioning it, and the
  // label is back.
  //
  // PLAN_UI_FIX_3 §10: forecastDeltaLabel over a hardcoded "明天发电比今天" —
  // prefers the richer `forecastDetail` once loaded (same detail ?? card
  // precedence SolarForecastHeader itself uses for the number this label
  // captions) so the two never disagree about which quantity is on screen.
  const primaryLabel = isGrid ? grid.accountPrimaryLabel : isForecast ? forecastDeltaLabel(forecastDetail ?? forecastCard) : isCamera ? "" : "当前功率";
  // Grid's headline is money (¥ prefix, below), not a trailing energy unit.
  // Camera has no headline number at all (see `primary` above), so its unit
  // is moot, but it's kept in this same ternary chain rather than a separate
  // guard so a future domain added here can't forget one branch of the pair.
  const unit = isGrid ? "" : isCamera ? "" : "W";
  // The dialog half of the shared-layout morph — must stay the same tween as
  // energy-domain-card.tsx's `morphTransition`, which is why both now resolve
  // it through the one shared motion vocabulary instead of each spelling out
  // duration 0.3 / ease [0.22,1,0.36,1] by hand.
  const transition = motionTransition(reducedMotion);

  React.useEffect(() => {
    if (!open) {
      setContentReady(false);
      return;
    }
    if (reducedMotion) {
      setContentReady(true);
      return;
    }
    setContentReady(false);
    const timer = window.setTimeout(() => setContentReady(true), 320);
    return () => window.clearTimeout(timer);
  }, [open, reducedMotion]);

  return (
    <Dialog.Root open={open !== null} onOpenChange={(next) => { if (!next) onClose(); }}>
      <AnimatePresence>
        {open ? (
          <Dialog.Portal keepMounted>
            <Dialog.Backdrop render={<motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: reducedMotion ? 0 : 0.16 }} />} className="fixed inset-0 z-40 bg-slate-950/38 sm:backdrop-blur-[2px]" />
            <Dialog.Viewport className="fixed inset-0 z-50 overflow-y-auto overscroll-contain p-0 sm:p-5">
              <Dialog.Popup
                aria-label={`${title}详情`}
                render={<motion.section initial={false} data-testid="domain-morph-shell" data-expanded="true" layoutId={`domain-shell-${open}`} transition={transition} onLayoutAnimationComplete={() => setContentReady(true)} />}
                className={cn(DETAIL_DIALOG_SHELL, DOMAIN_SURFACE_CLASS[open])}
              >
                <div className="relative mx-auto max-w-3xl">
                  {/* PLAN_UI_FIX_3 §7: split from one padded block into a
                      sticky row (domain identity — which of the three
                      "国家用电/逆变器/太阳能发电预测" this is, the plug
                      status badge, the close button) plus the rest, which
                      scrolls away underneath it. This is the standard
                      large-title-collapses-to-a-nav-bar pattern: the big
                      number is the opening moment's protagonist, but once the
                      reader has scrolled past it, staying oriented about
                      *which* domain they're looking at — and always having
                      the close button in reach — matters more, especially for
                      an elderly reader who may have scrolled several
                      screens into a calendar. An explicit background here
                      (matching the popup's own DOMAIN_SURFACE_CLASS) is
                      required: without it the scrolled content would show
                      through the sticky row rather than sitting behind it. */}
                  <div data-testid="detail-title-row" className={cn("sticky top-0 z-30 flex items-center justify-between gap-3 px-3 pt-[max(18px,env(safe-area-inset-top))] pb-3 sm:px-7 sm:pt-7", DOMAIN_SURFACE_CLASS[open])}>
                    {/* PLAN_UI_FIX_4 §2: the dialog half of the same fix as
                        energy-domain-card.tsx's title/label/number — `layout`
                        (matched to the same `transition` the shell itself
                        uses) so this text doesn't visibly warp while the
                        shell's own non-uniform scale is mid-morph. See that
                        file's comment for the measured reasoning. */}
                    {/* Same title + caveat pairing as the card it morphed out
                        of; flex-wrap lets a 320px phone put the badge on its
                        own line instead of truncating the title. */}
                    <div className="flex min-w-0 flex-wrap items-center">
                      <motion.p layout transition={transition} className="min-w-0 truncate text-xl font-bold">{title}</motion.p>
                      {open === "solar-inverter" ? <PartialInverterBadge inverter={snapshot.inverter} /> : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {/* PLAN_UI_FIX_3 §4: "记录插座当前状态" only makes sense
                          while looking at the inverter's own domain. */}
                      {open === "solar-inverter" ? (
                        <InverterStatusBadge inverter={snapshot.inverter} stale={snapshot.freshness.xiaomi_home.status !== "ok"} />
                      ) : null}
                      {/* PLAN_REF.MD §7.1: camera detail view's own top-right
                          badge, the debug-layer door §0 describes. Interactive
                          by construction (Sheet-wrapped, same as
                          InverterStatusBadge above) -- §7.5 names the
                          reference project's own P0 defect for shipping
                          exactly this non-clickable, and this must not repeat
                          it. */}
                      {open === "camera" ? <><div ref={setCameraManagementTarget} className="empty:hidden" /><CameraObservabilityBadge reducedMotion={reducedMotion} /></> : null}
                      <Dialog.Close render={<Button variant="outline" size="icon" />}><X className="size-5" aria-hidden="true" /><span className="sr-only">关闭</span></Dialog.Close>
                    </div>
                  </div>

                  <div className="px-3 pb-[calc(28px+env(safe-area-inset-bottom))] sm:px-7 sm:pb-8">
                  {primaryLabel ? <motion.p layout transition={transition} className="mt-2 text-base font-semibold text-[var(--muted)]">{primaryLabel}</motion.p> : null}
                  {isForecast ? (
                    <SolarForecastHeader card={forecastCard} detail={forecastDetail} />
                  ) : isCamera ? null : (
                    <motion.p layout transition={transition} className="mt-1 text-[clamp(2rem,10vw,3rem)] font-bold tracking-[-0.045em] tabular-nums">
                      {isGrid ? <AnimatedNumber value={primary} prefix="¥" decimals={2} /> : (primary ?? "—")}
                      {!isGrid && primary !== null && unit ? <span className="ml-2 text-xl font-semibold tracking-normal text-[var(--muted)]">{unit}</span> : null}
                    </motion.p>
                  )}
                  {/* PLAN_UI_FIX_4 §3 follow-up: balance_date belongs right
                      beside the number it dates, not in its own DetailSection
                      a few hundred pixels below — a reader has to hold the
                      number in their head to connect the two otherwise. Grid
                      only: the card position this mirrors (EnergyDomainCard)
                      is reserved for the three usage rows and has no room for
                      it, so this line exists only here, once. Never renders a
                      fabricated date — absent balance_date means no line. */}
                  {isGrid && snapshot.account?.balance_date ? <p className="mt-1 text-sm text-[var(--muted)]">截至 {snapshot.account.balance_date}</p> : null}

                  {/* PLAN_UI_FIX_4 §2: this used to be gated on contentReady's
                      *existence* — a `<div className="h-24" />` placeholder
                      stood in until contentReady flipped, at which point the
                      shell's natural height jumped from ~96px to its full
                      content height in one render. Because the shell is
                      layoutId-tracked, Motion picked that jump up as a
                      second, unrelated layout animation and visibly
                      squished/un-squished the *whole shell* a second time,
                      roughly 300-680ms after the real open-morph had already
                      settled — measured with an instrumented timeline (see
                      the delivery report), not guessed. Content is now always
                      mounted, in normal document flow, from the moment the
                      dialog opens: the shell's natural full height is already
                      correct on the very first frame, so the one real morph
                      (card -> dialog) targets the true final size directly
                      and there is nothing left to mis-animate afterward.
                      contentReady now gates only *visibility* (opacity/y),
                      never existence. `inert` keeps the still-fading-in
                      content out of tab order and the accessibility tree
                      until it settles — mounted-but-invisible must not be
                      reachable by keyboard or a screen reader. */}
                  <motion.div
                    initial={reducedMotion ? false : { opacity: 0, y: 8 }}
                    animate={contentReady ? { opacity: 1, y: 0 } : { opacity: 0, y: 8 }}
                    transition={{ duration: reducedMotion ? 0 : 0.16 }}
                    className="mt-5"
                    inert={!contentReady}
                  >
                    {isGrid ? (
                      <div className="space-y-5">
                        <AccountBalanceCard account={snapshot.account} />
                        <EnergyCalendar
                          rows={gridRows}
                          domain="grid"
                          monthlySummaries={gridMonthlySummaries}
                          generatedAt={snapshot.generated_at}
                          completeThrough={snapshot.calendar?.grid_daily_window.complete_through ?? snapshot.series.grid_daily.at(-1)?.date ?? null}
                          showCharge
                          revealGate={contentReady}
                        />
                        <YearlyTotals yearly={snapshot.yearly} />
                      </div>
                    ) : isForecast ? (
                      forecastDetail ? <SolarForecastDetailView detail={forecastDetail} reducedMotion={reducedMotion} />
                        : forecastError ? <SectionPlaceholder className="h-40">暂时无法加载太阳能发电预测详情。</SectionPlaceholder>
                          : <SectionPlaceholder className="h-40">正在加载详情…</SectionPlaceholder>
                    ) : isCamera ? (
                      // PLAN_CAMERA.md §1: "上面是此刻的实时画面，下面是时间线".
                      // Both halves are gated on `active={open === "camera"}`,
                      // re-evaluated every render, so closing the dialog or
                      // navigating away tears the preview session down
                      // immediately and stops the timeline's reads -- neither
                      // ever runs from the home screen (§1.1).
                      //
                      // PLAN_CAM_UI_2.md §2 step 1 (#3, measured §1.1: the top
                      // slot used to be REPLACED by CameraPlaybackPlayer on a
                      // tap, which put the player off-screen for whichever row
                      // near the bottom of a long day the viewer had just
                      // tapped -- "他看不到自己刚点的那个东西"). The live feed
                      // now stays permanently in this top slot; §C's "点时间线
                      // 某条 -> 从那一刻开始播" is satisfied by CameraTimeline
                      // itself, which renders the player directly under
                      // whichever row (or, for a density-strip tap with no
                      // row to anchor to, day section) the viewer actually
                      // tapped -- see that file's own top comment for the
                      // full reasoning, including why the selection state
                      // moved there instead of staying here.
                      <div className="space-y-4">
                        <CameraLivePreview active={open === "camera"} reducedMotion={reducedMotion} approvalPortalTarget={cameraManagementTarget} />
                        <CameraTimeline active={open === "camera"} reducedMotion={reducedMotion} />
                        {/* Device info and the raw recorder tags live in the
                            badge's panel (user, 2026-09-27). */}
                      </div>
                    ) : (
                      <div className="space-y-5">
                        <DetailSection aria-labelledby="solar-daily-title" className="space-y-4 p-3 sm:p-5">
                          <div><h3 id="solar-daily-title" className="text-xl font-bold">每日用电</h3></div>
                          <EnergyCalendar rows={solarRows} domain="inverter" generatedAt={snapshot.generated_at} completeThrough={snapshot.calendar?.solar_daily_window.complete_through ?? null} todayIsProvisional monthRange={inverterMonthRange} revealGate={contentReady} />
                        </DetailSection>
                        <DetailSection className="p-3 sm:p-5">
                          <div className="mb-4 flex flex-wrap items-center justify-between gap-2"><h3 className="text-xl font-bold">{powerWindowTitle}</h3><span className="text-sm font-semibold text-[var(--muted)]">{relativeAge(solarDomain?.primary.observed_at ?? snapshot.freshness.xiaomi_home.source_updated_at)}</span></div>
                          {solarPoints.length > 1 ? <EnergyChart title={`${powerWindowTitle}时间序列`} option={powerOption} className="h-[320px] sm:h-[380px]" /> : <SectionPlaceholder className="h-56">正在积累功率记录</SectionPlaceholder>}
                        </DetailSection>
                        <PowerExtremes points={solarPoints} />
                      </div>
                    )}
                  </motion.div>
                  </div>
                </div>
              </Dialog.Popup>
            </Dialog.Viewport>
          </Dialog.Portal>
        ) : null}
      </AnimatePresence>
    </Dialog.Root>
  );
}

// PLAN_UI_FIX_3 §3: always one row of two columns, never stacked on a phone
// (the old `grid gap-3 sm:grid-cols-2` fell back to a single column below
// `sm`) — tightened padding/gaps/type at the small end keep both cards
// inside a 320px viewport without the value itself losing readability.
// Timestamps reuse §2's short format (date kept, seconds dropped): even
// though the window is now a fixed 24h (so a peak/low can no longer land two
// calendar days back the way it could before PLAN_UI_FIX_5 §2.1), it can
// still fall on yesterday's date relative to "now", so the date is kept.
//
// PLAN_UI_FIX_5 §2.1 follow-up: labels read "近期峰值"/"近期低点" ("recent"),
// a vague leftover from when the window's real span was whatever the samples
// happened to cover. It is now the exact same fixed 24h window the chart
// heading above states, so the labels say that plainly instead -- the fixed
// window makes this honest at any sample count, unlike the old heading,
// which had to degrade below two samples because its span was derived from
// them.
function PowerExtremes({ points }: { points: Array<{ observed_at: string; value_integer: number }> }) {
  if (!points.length) return null;
  const highest = [...points].sort((left, right) => right.value_integer - left.value_integer)[0]!;
  const lowest = [...points].sort((left, right) => left.value_integer - right.value_integer)[0]!;
  return (
    <section className="grid grid-cols-2 gap-2 sm:gap-3">
      <div className="rounded-[20px] bg-[var(--inverter-surface)] p-3 sm:p-4">
        <ArrowUp className="size-5 text-[var(--inverter-ink)]" aria-hidden="true" />
        <p className="mt-2 text-sm text-[var(--muted)] sm:text-base">近24小时峰值</p>
        <p className="mt-1 text-xl font-bold tabular-nums sm:text-2xl">{highest.value_integer} W</p>
        <p className="mt-1 text-xs text-[var(--muted)] sm:text-sm">{shanghaiShortDateTimeLabel(highest.observed_at)}</p>
      </div>
      <div className="rounded-[20px] bg-[var(--surface)] p-3 sm:p-4">
        <ArrowDown className="size-5 text-[var(--muted)]" aria-hidden="true" />
        <p className="mt-2 text-sm text-[var(--muted)] sm:text-base">近24小时低点</p>
        <p className="mt-1 text-xl font-bold tabular-nums sm:text-2xl">{lowest.value_integer} W</p>
        <p className="mt-1 text-xs text-[var(--muted)] sm:text-sm">{shanghaiShortDateTimeLabel(lowest.observed_at)}</p>
      </div>
    </section>
  );
}

// PLAN_UI_FIX_4 §3 follow-up: this used to render unconditionally once
// `account` existed, which meant "账户余额" (a heading promising a balance)
// with no balance under it in the normal case — the balance moved up to the
// dialog's own primary number, and balance_date moved up beside it (see
// above), leaving this card with nothing to say most of the time. A
// title/content mismatch is exactly the class of bug the other two fixes
// this round were about, so: renders nothing at all unless there is a real
// positive history_owe or penalty to report, and the heading says what the
// card actually contains instead of repeating "余额" a third time on the
// same screen. Never fabricates either amount.
function AccountBalanceCard({ account }: { account: DashboardSnapshot["account"] }) {
  if (!account) return null;
  const owe = account.history_owe_cny !== null && Number(account.history_owe_cny) > 0 ? account.history_owe_cny : null;
  const penalty = account.penalty_cny !== null && Number(account.penalty_cny) > 0 ? account.penalty_cny : null;
  if (owe === null && penalty === null) return null;
  return (
    <DetailSection className="border-[var(--warning)] bg-[var(--warning-soft)] p-4 sm:p-5">
      <div className="flex items-center gap-2">
        <TriangleAlert className="size-5 text-[var(--warning-ink)]" aria-hidden="true" />
        <h3 className="text-xl font-bold">欠费提醒</h3>
      </div>
      <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-base font-semibold text-[var(--warning-ink)]">
        {owe !== null ? <p>欠费 ¥{owe}</p> : null}
        {penalty !== null ? <p>滞纳金 ¥{penalty}</p> : null}
      </div>
    </DetailSection>
  );
}

// "全局：年度累计" — the yearly cumulative layer sits at the bottom of the
// grid detail view, below the multi-month calendar.
function YearlyTotals({ yearly }: { yearly: DashboardSnapshot["yearly"] }) {
  if (!yearly || !yearly.year) return null;
  return (
    <DetailSection aria-labelledby="yearly-totals-title" className="p-4 sm:p-5">
      <h3 id="yearly-totals-title" className="text-xl font-bold">{yearly.year}年累计</h3>
      <div className="mt-4 grid grid-cols-2 gap-3">
        <div className="rounded-2xl bg-[var(--surface-muted)] p-3">
          <p className="text-sm text-[var(--muted)]">累计用电</p>
          <p className="mt-2 text-xl font-bold tabular-nums sm:text-2xl">{yearly.grid_energy_year_kwh === null ? "—" : <AnimatedNumber value={yearly.grid_energy_year_kwh} unit="度" decimals={1} />}</p>
        </div>
        <div className="rounded-2xl bg-[var(--surface-muted)] p-3">
          <p className="text-sm text-[var(--muted)]">累计电费</p>
          <p className="mt-2 text-xl font-bold tabular-nums sm:text-2xl"><AnimatedNumber value={yearly.grid_charge_year_cny} prefix="¥" decimals={2} /></p>
        </div>
      </div>
    </DetailSection>
  );
}

// 2026-12-17: when the small inverter can't be read, the HA combined template
// falls back to the big inverter alone, so every inverter figure on screen
// covers only that one. Rendered on both the card and the detail title row,
// and only for an explicit `true`: false/undefined (older snapshots, servers
// predating the field) render nothing, never a guess. `ml-2` rather than the
// parent's flex `gap` because Chrome 74 (荣耀 9X WebView) lacks flex gap.
export function PartialInverterBadge({ inverter }: { inverter: DashboardSnapshot["inverter"] }) {
  if (inverter?.small_inverter_missing !== true) return null;
  return <Badge variant="warning" data-testid="solar-partial-inverter-badge" className="ml-2">仅大逆变器</Badge>;
}

// PLAN_UI_FIX_3 §4 / phase 3 F7: the plug's temperature — a real safety
// signal (measured 49-55°C under 1500W+ load in production), display-only,
// no threshold/alarm logic invented here — pinned in the sticky header row
// (§7) next to the domain title it belongs to.
//
// F7: this was the user's own named counter-example — "插座温度" was a bare
// Badge, structurally unclickable, when their stated rule is that anything
// displayed should be clickable and open that device's stats. It is now a
// real SheetTrigger, reusing SystemStatusPill's exact interaction vocabulary
// (Sheet + SheetTrigger + StaggerReveal) instead of a second popup
// mechanism. `nativeButton={false}` matters here, not just style: the
// trigger's render target is this Badge (a <span>), and @base-ui's
// DialogTrigger defaults to `nativeButton=true`, which asks for `type=
// "button"` and native <button> semantics — meaningless on a <span> and,
// worse, silently drops keyboard (Enter/Space) activation, since useButton's
// non-native activation path only runs when nativeButton is explicitly
// false. Verified against @base-ui/react's own useButton/useFocusableWhenDisabled
// source, not assumed: false gets `role="button"`, `tabIndex=0`, and the
// Enter/Space handling a real button gets natively.
//
// Panel content is deliberately thin: contracts/dashboard.ts's `inverter`
// carries two readings, temperature_c and source_updated_at (its third field,
// small_inverter_missing, is PartialInverterBadge's, not this panel's). There is
// no uptime and no next-restart-time anywhere in this system (PLAN_GO2RTC.md
// §7.4) — inventing one to pad the panel out to three rows would contradict
// this same file's own "—", never 0" convention, so it isn't done. The
// inverter's power/energy numbers are a separate dataset (snapshot.domains
// ["solar-inverter"]) already shown as this same dialog's own primary number
// and secondary rows — repeating them here would be redundant, not
// additive, so the panel doesn't.
//
// `value` (the same string the trigger itself prints) is reused verbatim for
// the panel's headline number rather than re-run through AnimatedNumber:
// temperature_c is a pre-formatted string from upstream with no documented
// decimal-precision contract, and AnimatedNumber's fixed `decimals` would
// either invent a trailing zero or round away a real digit — either way a
// fabricated presentation of a real reading. Renders "—", never "0", when
// the reading is absent; renders nothing when there is no inverter to
// report on. `stale` (from snapshot.freshness.xiaomi_home.status !== "ok")
// only ever swaps the trigger's tint and the panel's own freshness copy —
// the wording stays a plain statement of fact either way, never an invented
// alert.
function InverterStatusBadge({ inverter, stale }: { inverter: DashboardSnapshot["inverter"]; stale: boolean }) {
  if (!inverter) return null;
  const value = inverter.temperature_c === null ? "—" : `${inverter.temperature_c}°C`;
  return (
    <Sheet>
      <SheetTrigger
        nativeButton={false}
        render={<Badge data-testid="inverter-status-badge" variant={stale ? "warning" : "inverter"} />}
        aria-label={`插座温度 ${value}，${relativeAge(inverter.source_updated_at)}，查看详情`}
      >
        <Thermometer className="size-4" aria-hidden="true" />
        <span className="tabular-nums">{value}</span>
      </SheetTrigger>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>插座温度</SheetTitle>
          <SheetDescription>
            {stale ? "插座数据当前不是最新，这个读数可能滞后于实际温度。" : "逆变器插座自身的温度读数，用于留意插座是否过热。"}
          </SheetDescription>
        </SheetHeader>
        <div className="mt-6 space-y-3">
          <StaggerReveal index={0}>
            <div className="rounded-2xl bg-[var(--surface-muted)] p-4">
              <p className="text-sm text-[var(--muted)]">当前温度</p>
              <p className="mt-2 text-3xl font-bold tabular-nums">{value}</p>
            </div>
          </StaggerReveal>
          <StaggerReveal index={1}>
            <div className="rounded-2xl bg-[var(--surface-muted)] p-4">
              <div className="flex items-center justify-between gap-3">
                <span className="text-base font-semibold">读数时间</span>
                <Badge variant={stale ? "warning" : "neutral"}>{relativeAge(inverter.source_updated_at)}</Badge>
              </div>
              {inverter.source_updated_at ? (
                <p className="mt-2 text-sm text-[var(--muted)]">{shanghaiShortDateTimeLabel(inverter.source_updated_at)}</p>
              ) : null}
            </div>
          </StaggerReveal>
        </div>
      </SheetContent>
    </Sheet>
  );
}
