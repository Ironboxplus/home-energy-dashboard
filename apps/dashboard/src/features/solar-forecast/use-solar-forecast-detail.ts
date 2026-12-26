"use client";

import * as React from "react";
import { solarForecastDetailSchema, type SolarForecastDetail } from "@/contracts/solar-forecast";

// The dashboard snapshot only inlines a lean solar_forecast_card summary
// (see contracts/dashboard.ts's v2.1 note); the richer detail payload (16-day
// bars, hourly curve, backtest, calibration, seasonal estimates) lives behind
// its own route and is fetched on demand only once the detail dialog opens
// for the "solar-forecast" domain, mirroring how the other two domains
// already carry their full series inline in the snapshot instead.
export function useSolarForecastDetail(active: boolean): { detail: SolarForecastDetail | null; error: boolean } {
  const [detail, setDetail] = React.useState<SolarForecastDetail | null>(null);
  const [error, setError] = React.useState(false);

  React.useEffect(() => {
    if (!active) return;
    const controller=new AbortController();
    setError(false);
    const refresh=()=>fetch("/api/v1/solar/forecast", { signal:controller.signal,cache:"no-store",headers: { accept: "application/json" } })
      .then((response) => {
        if (!response.ok) throw new Error(`unexpected status ${response.status}`);
        return response.json();
      })
      .then((payload) => {
        if (controller.signal.aborted) return;
        setDetail(solarForecastDetailSchema.parse(payload));
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    void refresh();
    const interval=window.setInterval(()=>{if(document.visibilityState==="visible")void refresh();},60_000);
    return () => {
      controller.abort();window.clearInterval(interval);
    };
  }, [active]);

  return { detail, error };
}
