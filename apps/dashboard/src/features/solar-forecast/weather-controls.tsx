"use client";

import * as React from "react";
import { Dialog } from "@base-ui/react/dialog";
import { Bell, Check, Settings, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  weatherPreferencesSchema,
  weatherIntelligenceSchema,
  type WeatherPreferences,
  type WeatherIntelligence,
} from "@/contracts/weather-intelligence";

export function WeatherControls({ data }: { data: WeatherIntelligence }) {
  const [personal, setPersonal] = React.useState<{
    source: WeatherIntelligence;
    value: WeatherIntelligence;
  } | null>(null);
  const [preferences, setPreferences] =
    React.useState<WeatherPreferences | null>(null);
  const [open, setOpen] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/v1/weather/preferences", {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const body = await response.json();
        if (body.authorized !== true) return;
        setPreferences(weatherPreferencesSchema.parse(body.preferences));
        setPersonal({
          source: data,
          value: weatherIntelligenceSchema.parse(body.intelligence),
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("提醒设置暂时无法读取");
      });
    return () => controller.abort();
  }, [data]);
  const events = (personal?.source === data ? personal.value : data).events;
  const save = async (body: unknown) => {
    const response = await fetch("/api/v1/weather/preferences", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error("保存失败，请重试");
    const latest = await fetch("/api/v1/weather/preferences", {
      cache: "no-store",
    });
    if (!latest.ok) throw new Error("设置已保存，重新读取失败");
    const payload = await latest.json();
    if (payload.authorized !== true) throw new Error("请重新验证设备");
    setPreferences(weatherPreferencesSchema.parse(payload.preferences));
    setPersonal({
      source: data,
      value: weatherIntelligenceSchema.parse(payload.intelligence),
    });
  };
  return (
    <div className="flex items-center gap-2" data-testid="weather-controls">
      {data.air_quality.status === "ok" && data.air_quality.aqi !== null ? (
        <Badge
          variant={data.air_quality.aqi > 100 ? "warning" : "neutral"}
          title={data.air_quality.attribution}
        >
          AQI {Math.round(data.air_quality.aqi)}
        </Badge>
      ) : null}
      {events.length > 0 ? (
        <details className="relative">
          <summary className="flex h-8 cursor-pointer list-none items-center gap-1 rounded-full bg-[var(--warning-soft)] px-3 text-sm font-semibold text-[var(--warning-ink)]">
            <Bell className="size-4" />
            {events.length} 条提醒
          </summary>
          <div className="absolute right-0 top-10 z-20 max-h-80 w-[min(280px,calc(100vw-48px))] overflow-y-auto rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-3 shadow-[var(--shadow-overlay)]">
            {events.map((event) => (
              <div
                className="border-b border-[var(--border)] py-3 first:pt-0 last:border-0 last:pb-0"
                key={event.id}
              >
                <p className="font-semibold">{event.title}</p>
                <p className="mt-1 whitespace-pre-line text-sm">
                  {event.detail}
                </p>
                <p className="mt-1 text-xs text-[var(--muted)]">
                  {event.sender ?? "看板提醒"} ·{" "}
                  {new Date(event.expires_at).toLocaleString("zh-CN", {
                    timeZone: "Asia/Shanghai",
                    month: "numeric",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                    hour12: false,
                  })}
                </p>
                {event.attribution.map((a, i) => (
                  <p key={i} className="text-xs text-[var(--muted)]">
                    {a}
                  </p>
                ))}
                {preferences ? (
                  <Button
                    size="badge"
                    variant="ghost"
                    className="mt-2"
                    onClick={() => {
                      setError(null);
                      void save({
                        acknowledge: event.id,
                        revision: event.revision,
                      }).catch((e) => setError(e.message));
                    }}
                  >
                    <Check className="size-4" />
                    已读
                  </Button>
                ) : null}
              </div>
            ))}
            {error ? (
              <p role="alert" className="text-sm text-[var(--danger)]">
                {error}
              </p>
            ) : null}
          </div>
        </details>
      ) : null}
      {preferences ? (
        <Dialog.Root open={open} onOpenChange={setOpen}>
          <Dialog.Trigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label="天气提醒设置"
              />
            }
          >
            <Settings className="size-4" />
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Backdrop className="fixed inset-0 z-[70] bg-slate-950/40" />
            <Dialog.Viewport className="fixed inset-0 z-[80] grid items-end justify-items-center p-3 sm:items-center">
              <Dialog.Popup className="relative max-h-[85vh] w-full max-w-sm overflow-y-auto rounded-[20px] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-[var(--shadow-overlay)] outline-none">
                <Dialog.Title className="pr-10 text-xl font-bold">
                  天气提醒
                </Dialog.Title>
                <Dialog.Close
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="absolute right-3 top-3"
                      aria-label="关闭天气提醒设置"
                    />
                  }
                >
                  <X className="size-5" />
                </Dialog.Close>
                {open ? (
                  <ReminderForm preferences={preferences} save={save} />
                ) : null}
              </Dialog.Popup>
            </Dialog.Viewport>
          </Dialog.Portal>
        </Dialog.Root>
      ) : error ? (
        <span role="alert" className="text-xs text-[var(--danger)]">
          {error}
        </span>
      ) : null}
    </div>
  );
}

function ReminderForm({
  preferences,
  save,
}: {
  preferences: WeatherPreferences;
  save: (body: unknown) => Promise<void>;
}) {
  const [draft, setDraft] = React.useState(preferences);
  const [status, setStatus] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  return (
    <form
      className="mt-5 space-y-4"
      onSubmit={async (event) => {
        event.preventDefault();
        const parsed = weatherPreferencesSchema.safeParse(draft);
        if (!parsed.success) {
          setStatus("请检查时间范围");
          return;
        }
        setSaving(true);
        setStatus(null);
        try {
          await save({ preferences: parsed.data });
          setStatus("已保存");
        } catch (e) {
          setStatus(e instanceof Error ? e.message : "保存失败，请重试");
        } finally {
          setSaving(false);
        }
      }}
    >
      <label className="flex items-center justify-between gap-3">
        <span>天气变化提醒</span>
        <input
          type="checkbox"
          className="size-5 accent-[var(--forecast-ink)]"
          checked={draft.reminders}
          onChange={(e) => setDraft({ ...draft, reminders: e.target.checked })}
        />
      </label>
      <fieldset className="grid grid-cols-2 gap-3">
        <legend className="mb-2 text-sm text-[var(--muted)]">安静时段</legend>
        {(
          [
            ["quiet_start", "开始"],
            ["quiet_end", "结束"],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="text-sm">
            {label}
            <select
              className="mt-1 h-11 w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3"
              value={draft[key]}
              onChange={(e) =>
                setDraft({ ...draft, [key]: Number(e.target.value) })
              }
            >
              {Array.from({ length: 24 }, (_, hour) => (
                <option key={hour} value={hour}>
                  {String(hour).padStart(2, "0")}:00
                </option>
              ))}
            </select>
          </label>
        ))}
      </fieldset>
      <Button type="submit" size="sm" className="w-full" disabled={saving}>
        {saving ? "保存中" : "保存"}
      </Button>
      {status ? (
        <p role="status" className="text-sm">
          {status}
        </p>
      ) : null}
    </form>
  );
}

export function WeatherVerification({ data }: { data: WeatherIntelligence }) {
  return (
    <div className="space-y-3 text-sm">
      <div className="space-y-2">
        {data.sources.map((source) => (
          <div
            key={source.model}
            className="flex items-center justify-between gap-2"
          >
            <span className="min-w-0 break-words">
              {source.name} · {source.model}
            </span>
            <Badge variant={source.status === "ok" ? "success" : "neutral"}>
              {source.status === "ok"
                ? "已更新"
                : source.status === "unconfigured"
                  ? "待配置"
                  : source.status === "stale"
                    ? "已过期"
                    : "等待数据"}
            </Badge>
          </div>
        ))}
      </div>
      {data.verification.scores.map((score) => (
        <p key={`${score.model}:${score.lead_hours}`}>
          {score.model} ·{" "}
          {score.lead_hours < 0
            ? "日前"
            : score.lead_hours === 0
              ? "24小时内"
              : score.lead_hours === 24
                ? "提前1–3天"
                : "提前3天以上"}{" "}
          · {score.samples} 次 · 平均误差{" "}
          {score.temperature_mae_c !== null
            ? `${score.temperature_mae_c.toFixed(1)}°C`
            : score.solar_mae_kwh !== null
              ? `${score.solar_mae_kwh.toFixed(1)}度`
              : "—"}
        </p>
      ))}
      {data.verification.rain_scores.map((score) => (
        <p key={`${score.model}:${score.lead_hours}`}>
          {score.model} · 降雨 Brier {score.brier.toFixed(3)} · {score.samples}{" "}
          次
        </p>
      ))}
      <dl>
        <dt className="text-[var(--muted)]">核验参考</dt>
        <dd>和风网格 · 逆变器</dd>
      </dl>
      <p className="text-xs text-[var(--muted)]">
        {data.air_quality.attribution}
        {data.air_quality.pm25 !== null
          ? ` · PM2.5 ${data.air_quality.pm25.toFixed(1)} µg/m³`
          : ""}
      </p>
    </div>
  );
}
