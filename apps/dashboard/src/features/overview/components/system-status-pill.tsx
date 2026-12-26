"use client";

import * as React from "react";
import { ChevronDown, CircleCheck, HousePlug, Loader2, RefreshCw, Smartphone, TriangleAlert } from "lucide-react";
import { z } from "zod";
import type { DashboardSnapshot } from "@/contracts/dashboard";
import { observabilityEventSchema, observabilitySummarySchema, type ObservabilityEvent, type ObservabilitySummary } from "@/contracts/observability";
import type { CollectorStatus } from "@/domain/health";
import type { BrowserStreamStatus, LiveDashboardState } from "@/features/realtime/live-reducer";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { formatShanghaiTime, relativeAge } from "@/domain/presentation/time-presentation";
import { describeFailureReason, latestFailureEvent } from "@/domain/presentation/failure-reason";
import { RefreshButton } from "@/features/overview/components/refresh-button";
import { StaggerReveal } from "@/components/motion/stagger-reveal";

const OBSERVABILITY_POLL_MS = 30_000;
const eventsResponseSchema = z.object({ events: z.array(observabilityEventSchema) });

// PLAN_UI_FIX_2 §12.1 (user's own words, verbatim): "我们这个 APP 不关心延迟，
// 也不关心延迟的变动。我们只关心，如果更新失败了，或者说我们的后端连接失败
// 了，到底是为什么就行了。" The panel answers exactly two questions -- are the
// three real chains up, and why not -- and nothing else. No latency curve, no
// p95, no minute-bucket chart, no streak count: a chain is either "正常" or
// "失败", each with a real last-success time, and a failure only ever shows
// its cause, never a number that needs interpreting.
//
// §12.6 adds one exception to that binary: a chain must not be called "失败"
// before any real signal about it has arrived. An unconfirmed chain is a
// third state, "pending" -- calm, never red, never counted toward the
// trigger's 异常数 -- until an actual observation proves it ok or down. This
// is the same class of mistake §6.2 fixed for source freshness one layer
// down: "we have not heard yet" is not "it is broken".
type ChainState = "ok" | "down" | "pending";
type ChainItem = {
  id: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  state: ChainState;
  lastSuccessAt: string | null;
  // Populated only when state === "down" -- a chain that is fine, or still
  // pending its first real signal, has nothing to explain, and the row
  // renders as a single quiet line with no expansion affordance at all (see
  // ChainRow below).
  reason: string | null;
};

// Home Assistant's own connection lifecycle (domain/health.ts) already names
// every non-live state in a way an elderly user's "为什么" can be answered
// from directly -- no stored diagnostic event is needed for this chain,
// because the realtime collector never writes one (see ha_websocket's
// recordDuration-only instrumentation); its live status, pushed over SSE on
// every heartbeat, is already the real, current fact.
const COLLECTOR_REASON: Partial<Record<CollectorStatus, string>> = {
  stopped: "连接尚未建立",
  connecting: "正在连接 Home Assistant",
  authenticating: "正在验证授权",
  subscribing: "正在订阅设备数据",
  reconnecting: "连接中断，正在重连",
  blocked: "授权失效，需要重新配置",
};

// Same reasoning for the browser's own SSE connection (features/realtime/
// use-live-dashboard.ts): this browser already knows exactly why it isn't
// live -- a round trip to ask the server would only restate what the client
// observed itself.
const BROWSER_REASON: Partial<Record<BrowserStreamStatus, string>> = {
  reconnecting: "网络中断，正在重连",
  offline: "手机网络已断开",
};

// ISO 8601 timestamps compare lexicographically in chronological order, so
// plain string comparison picks the later of two nullable freshness
// timestamps without a Date parse round trip.
function laterIso(left: string | null, right: string | null): string | null {
  if (!left) return right;
  if (!right) return left;
  return left > right ? left : right;
}

/**
 * Builds the panel's exactly-three rows (PLAN_UI_FIX_2 §12.1): 手机到看板
 * (browser↔backend, the SSE stream), Home Assistant 连接 (backend↔HA, the
 * realtime websocket collector), and 数据刷新 (the periodic refresh pipeline
 * that actually writes state_grid/xiaomi_home data and can fail per source).
 * Exported for direct unit testing, same as the old statusItems() this
 * replaces.
 */
export function chainStatusItems(live: LiveDashboardState, snapshot: DashboardSnapshot, observability: ObservabilitySummary | null, events: ObservabilityEvent[]): ChainItem[] {
  // §12.6 applies here too: `initialLiveState` starts at "connecting", and
  // use-live-dashboard only dispatches "connecting" before the first
  // successful onopen (afterwards it is "reconnecting", and its watchdog flips
  // a stream that never opens to "reconnecting" as well). So "connecting"
  // means "we have not heard yet", not "it is broken" -- otherwise the
  // server-rendered HTML and the first seconds after hydration said a red
  // "1项异常" on every page load.
  const browserOk = live.browser === "live";
  const browserPending = live.browser === "connecting";
  const browser: ChainItem = {
    id: "browser",
    label: "手机到看板",
    icon: Smartphone,
    state: browserOk ? "ok" : browserPending ? "pending" : "down",
    lastSuccessAt: live.lastHeartbeatAt,
    reason: browserOk || browserPending ? null : (BROWSER_REASON[live.browser] ?? "连接中断"),
  };

  // §12.6: `live.collector` is `null` until the first heartbeat actually
  // arrives, so this chain is "pending" (not "down") until then -- see
  // live-reducer.ts and event-broker.ts's initialFrames.
  const collectorOk = live.collector === "live";
  const haLastSuccessAt = laterIso(snapshot.freshness.state_grid.collected_at, snapshot.freshness.xiaomi_home.collected_at);
  const ha: ChainItem = {
    id: "ha",
    label: "Home Assistant 连接",
    icon: HousePlug,
    state: collectorOk ? "ok" : live.collector === null ? "pending" : "down",
    lastSuccessAt: haLastSuccessAt,
    reason: collectorOk || live.collector === null ? null : (COLLECTOR_REASON[live.collector] ?? "连接中断"),
  };

  const refreshSources = observability?.refresh_sources ?? [];
  const refreshOk = refreshSources.every((entry) => entry.status === "ok");
  const failedSources = refreshSources.filter((entry) => entry.status !== "ok");
  const refreshFailureEvent = refreshOk ? null : failedSources
    .map((entry) => latestFailureEvent(events, "refresh", entry.source))
    .filter((event): event is ObservabilityEvent => event !== null)
    .sort((left, right) => right.occurred_at.localeCompare(left.occurred_at))[0] ?? null;
  const failedSourceLastSuccessAt = failedSources.reduce<string | null>(
    (latest, entry) => laterIso(latest, snapshot.freshness[entry.source].collected_at),
    null,
  );
  const refresh: ChainItem = {
    id: "refresh",
    label: "数据刷新",
    icon: RefreshCw,
    state: refreshOk ? "ok" : "down",
    lastSuccessAt: refreshOk ? snapshot.sync.last_success_at : failedSourceLastSuccessAt,
    // A failure this fresh (the panel was just opened) can briefly have no
    // event yet, because /api/v1/observability/events is only fetched once
    // the sheet opens (see useObservabilityEvents below) -- "刷新失败" is a
    // true, if less specific, statement for that narrow window, never a
    // fabricated cause.
    reason: refreshOk ? null : (refreshFailureEvent ? describeFailureReason(refreshFailureEvent) : "刷新失败"),
  };

  return [browser, ha, refresh];
}

export type PillTrigger = { kind: "ok" | "pending" | "down"; label: string; description: string };

/**
 * The header trigger's three states: any chain proven down -> red `N项异常`;
 * otherwise any chain still unconfirmed -> calm neutral `连接中` (never counted
 * as 异常); otherwise `运行正常`. Exported for direct unit testing.
 */
export function pillTrigger(items: ChainItem[]): PillTrigger {
  const failedCount = items.filter((item) => item.state === "down").length;
  if (failedCount > 0) return { kind: "down", label: `${failedCount}项异常`, description: "以下链路需要留意" };
  if (items.some((item) => item.state === "pending")) return { kind: "pending", label: "连接中", description: "正在确认各链路状态，稍等片刻" };
  return { kind: "ok", label: "运行正常", description: "手机、Home Assistant 与数据刷新都在正常工作" };
}

function useObservabilitySummary(): ObservabilitySummary | null {
  const [observability, setObservability] = React.useState<ObservabilitySummary | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const load = () => {
      fetch("/api/v1/observability/summary", { cache: "no-store", signal: controller.signal })
        .then((response) => response.json())
        .then((payload) => { const parsed = observabilitySummarySchema.safeParse(payload); if (parsed.success && !cancelled) setObservability(parsed.data); })
        .catch(() => undefined);
    };
    load();
    const interval = window.setInterval(load, OBSERVABILITY_POLL_MS);
    return () => { cancelled = true; controller.abort(); window.clearInterval(interval); };
  }, []);
  return observability;
}

function useObservabilityEvents(enabled: boolean): ObservabilityEvent[] {
  const [events, setEvents] = React.useState<ObservabilityEvent[]>([]);
  React.useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    fetch("/api/v1/observability/events", { cache: "no-store", signal: controller.signal })
      .then((response) => response.json())
      .then((payload) => { const parsed = eventsResponseSchema.safeParse(payload); if (parsed.success) setEvents(parsed.data.events); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [enabled]);
  return events;
}

export function SystemStatusPill({ live, snapshot }: { live: LiveDashboardState; snapshot: DashboardSnapshot }) {
  const [open, setOpen] = React.useState(false);
  const observability = useObservabilitySummary();
  const events = useObservabilityEvents(open);
  const items = React.useMemo(() => chainStatusItems(live, snapshot, observability, events), [live, snapshot, observability, events]);
  const trigger = pillTrigger(items);

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger render={<Button variant="secondary" size="badge" className={trigger.kind === "ok" ? "bg-[var(--success-soft)] text-[var(--success-ink)]" : trigger.kind === "pending" ? "bg-[var(--surface-muted)] text-[var(--muted)]" : "bg-[var(--danger-soft)] text-[var(--danger-ink)]"} />}>
        {trigger.kind === "ok" ? <CircleCheck className="size-3.5" aria-hidden="true" /> : trigger.kind === "pending" ? <Loader2 className="size-3.5" aria-hidden="true" /> : <TriangleAlert className="size-3.5" aria-hidden="true" />}
        {trigger.label}
      </SheetTrigger>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>系统状态</SheetTitle>
          <SheetDescription>{trigger.description}</SheetDescription>
        </SheetHeader>
        <div className="mt-6 space-y-3">
          {items.map((item, index) => <ChainRow key={item.id} item={item} index={index} />)}
        </div>
        <div className="mt-4 rounded-2xl bg-[var(--surface-muted)] p-4">
          <div className="flex items-center gap-2"><strong>看板快照</strong></div>
          <p className="mt-2 text-base">生成于 {formatShanghaiTime(snapshot.generated_at)}</p>
          <p className="mt-1 text-sm text-[var(--muted)]">同步结果：{snapshot.sync.status === "succeeded" ? "成功" : snapshot.sync.status === "failed" ? "失败" : snapshot.sync.status === "running" ? "进行中" : "空闲"}</p>
          {live.releaseId ? <p className="mt-1 text-sm text-[var(--muted)]">当前版本：{live.releaseId}</p> : null}
        </div>
        <RefreshButton />
      </SheetContent>
    </Sheet>
  );
}

// A chain that is fine -- or still pending its first real signal (§12.6) --
// renders as one quiet, non-interactive line: no chevron, nothing to expand,
// because there is nothing past "正常"/"检测中" + the last-success time to
// say. Only a chain a real signal has actually proven down becomes a
// Collapsible, and only then does opening it reveal the one thing worth
// asking: why.
function ChainRow({ item, index }: { item: ChainItem; index: number }) {
  const Icon = item.icon;
  const testId = `chain-${item.id}`;
  if (item.state !== "down") {
    return (
      <StaggerReveal index={index}>
        <div data-testid={testId} className="flex min-h-16 w-full items-center gap-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-3">
          <span className="grid size-11 place-items-center rounded-full bg-[var(--surface-muted)]"><Icon className="size-5" aria-hidden="true" /></span>
          <span className="min-w-0 flex-1">
            <strong className="block text-base">{item.label}</strong>
            <span className="mt-0.5 block truncate text-sm text-[var(--muted)]">上次成功 {relativeAge(item.lastSuccessAt)}</span>
          </span>
          {item.state === "ok" ? <Badge variant="success">正常</Badge> : <Badge variant="neutral">检测中</Badge>}
        </div>
      </StaggerReveal>
    );
  }
  return (
    <StaggerReveal index={index}>
      <Collapsible data-testid={testId}>
        <CollapsibleTrigger className="group flex min-h-16 w-full items-center gap-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-3 text-left outline-none hover:bg-[var(--surface-muted)] focus-visible:ring-3 focus-visible:ring-[var(--focus-ring)]">
          <span className="grid size-11 place-items-center rounded-full bg-[var(--surface-muted)]"><Icon className="size-5" aria-hidden="true" /></span>
          <span className="min-w-0 flex-1">
            <strong className="block text-base">{item.label}</strong>
            <span className="mt-0.5 block truncate text-sm text-[var(--muted)]">上次成功 {relativeAge(item.lastSuccessAt)}</span>
          </span>
          <Badge variant="danger">失败</Badge>
          <ChevronDown className="size-4 shrink-0 transition-transform duration-200 group-data-panel-open:rotate-180" aria-hidden="true" />
        </CollapsibleTrigger>
        <CollapsibleContent className="px-4 pb-3 pt-2 text-sm leading-relaxed text-[var(--muted)]">
          <p className="font-semibold text-[var(--danger-ink)]">{item.reason}</p>
        </CollapsibleContent>
      </Collapsible>
    </StaggerReveal>
  );
}
