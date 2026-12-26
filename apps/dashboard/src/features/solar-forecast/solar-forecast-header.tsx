"use client";
import * as React from "react";
import { AnimatedNumber } from "@/components/motion/animated-number";
import type {
  SolarForecastCard,
  SolarForecastDetail,
} from "@/contracts/solar-forecast";
import {
  forecastDeltaHeadline,
  forecastDeltaPercent,
  showsPredictedKwh,
} from "@/features/solar-forecast/forecast-mode";

export function SolarForecastHeader({
  card,
  detail,
}: {
  card: SolarForecastCard | null;
  detail: SolarForecastDetail | null;
}): React.ReactElement {
  // Once detail loads, even its nulls take precedence over the older card.
  const source = detail ?? card;
  const tomorrow = detail
    ? detail.tomorrow.predicted_kwh
    : (card?.predicted_kwh ?? null);
  const today = detail
    ? detail.today_predicted_kwh
    : (card?.today_predicted_kwh ?? null);
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3 border-b border-[var(--border)] pb-4">
      <p
        data-testid="solar-forecast-detail-primary"
        data-forecast-mode={source?.mode ?? "unknown"}
        className="text-3xl font-bold tracking-tight tabular-nums"
      >
        {forecastDeltaHeadline(forecastDeltaPercent(source)) ?? "—"}
      </p>
      {showsPredictedKwh(source) ? (
        <dl className="flex gap-4 text-right text-sm">
          <div>
            <dt className="text-[var(--muted)]">今天</dt>
            <dd className="font-semibold tabular-nums">
              <AnimatedNumber value={today} decimals={1} unit="度" />
            </dd>
          </div>
          <div>
            <dt className="text-[var(--muted)]">明天</dt>
            <dd className="font-semibold tabular-nums">
              <AnimatedNumber value={tomorrow} decimals={1} unit="度" />
            </dd>
          </div>
        </dl>
      ) : null}
    </div>
  );
}
