"use client";

import { useEffect, useRef, useState } from "react";
import * as echarts from "echarts/core";
import { BarChart, LineChart } from "echarts/charts";
import { AriaComponent, GridComponent, LegendComponent, MarkAreaComponent, MarkPointComponent, TooltipComponent } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { EnergyChartOption } from "@/features/energy/energy-chart-options";
import { DARK_CHART_THEME, LIGHT_CHART_THEME, darkChartTheme, lightChartTheme } from "@/features/energy/echart-themes";
import { THEME_ATTRIBUTE, type AppliedTheme } from "@/domain/theme";

// PLAN_UI_FIX_5 §2.4 follow-up: MarkAreaComponent was missing here the whole
// time night shading existed -- ECharts' modular build silently drops any
// series option key belonging to a component that was never registered via
// `echarts.use`, rather than warning or throwing. The night markArea was
// therefore a complete no-op regardless of colour/alpha; this, not contrast,
// is almost certainly why the household reported seeing nothing at all.
echarts.use([BarChart, LineChart, GridComponent, LegendComponent, TooltipComponent, MarkPointComponent, MarkAreaComponent, AriaComponent, CanvasRenderer]);
echarts.registerTheme(LIGHT_CHART_THEME, lightChartTheme);
echarts.registerTheme(DARK_CHART_THEME, darkChartTheme);

function currentTheme(): AppliedTheme {
  return document.documentElement.getAttribute(THEME_ATTRIBUTE) === "dark" ? "dark" : "light";
}

/**
 * Watches the one attribute the whole theme hangs off, so a chart repaints in
 * the new palette the moment the toggle is pressed. An ECharts theme can only
 * be chosen at init(), so the effect below keys on this and rebuilds the
 * instance; there is no setTheme().
 */
function useAppliedTheme(): AppliedTheme | null {
  const [theme, setTheme] = useState<AppliedTheme | null>(null);
  useEffect(() => {
    setTheme(currentTheme());
    const observer = new MutationObserver(() => setTheme(currentTheme()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: [THEME_ATTRIBUTE] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

type EnergyChartProps = { title: string; option: EnergyChartOption; className?: string };

export function EnergyChart({ title, option, className = "h-52" }: EnergyChartProps) {
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  const theme = useAppliedTheme();
  useEffect(() => {
    // Null until the first client effect has read the attribute. Initialising
    // before that would paint every chart in the light palette and then throw
    // it away one frame later on a dark device.
    if (!element.current || theme === null) return;
    chart.current = echarts.init(element.current, theme === "dark" ? DARK_CHART_THEME : LIGHT_CHART_THEME, { renderer: "canvas" });
    let resizeFrame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => chart.current?.resize());
    });
    observer.observe(element.current);
    return () => { cancelAnimationFrame(resizeFrame); observer.disconnect(); chart.current?.dispose(); chart.current = null; };
  }, [theme]);
  useEffect(() => {
    chart.current?.setOption(option as never, { notMerge: false, lazyUpdate: true });
  }, [option, theme]);
  return <div ref={element} role="img" aria-label={title} className={`${className} w-full`} />;
}
