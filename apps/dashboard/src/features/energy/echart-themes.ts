// ECharts draws its own chrome — axis lines, tick labels, legend text,
// tooltip box — and none of it can reach our CSS variables, because the chart
// is painted onto a canvas. Left alone it uses ECharts' built-in near-black
// text, which simply disappears on the dark page.
//
// These are registered as real ECharts *themes* rather than merged into each
// option object. A theme applies through `categoryAxis`/`valueAxis`, which
// covers every axis a chart has; merging a plain `yAxis: {...}` would only
// reach index 0 and would silently leave the forecast chart's second,
// right-hand cloud-cover axis unstyled.
//
// Literal colours, not var(--...): a canvas cannot resolve CSS variables.
// They are the same values as the corresponding tokens in styles/tokens.css
// and have to be changed together — there is no way to derive one from the
// other at paint time without a getComputedStyle round trip per chart.

export const LIGHT_CHART_THEME = "home-energy-light";
export const DARK_CHART_THEME = "home-energy-dark";

function themeFor(ink: string, muted: string, line: string, surface: string) {
  const axis = {
    axisLine: { lineStyle: { color: line } },
    axisTick: { lineStyle: { color: line } },
    axisLabel: { color: muted },
    splitLine: { lineStyle: { color: [line] } },
  };
  return {
    textStyle: { color: ink },
    title: { textStyle: { color: ink }, subtextStyle: { color: muted } },
    legend: { textStyle: { color: muted } },
    tooltip: {
      backgroundColor: surface,
      borderColor: line,
      textStyle: { color: ink },
    },
    categoryAxis: axis,
    valueAxis: axis,
    timeAxis: axis,
    logAxis: axis,
  };
}

// oklch(0.31 0.028 245) / oklch(0.485 0.024 245) / --border / --surface.
export const lightChartTheme = themeFor("#3b4657", "#6b7688", "#e3e0da", "#ffffff");
// The dark theme's --foreground-soft / --muted / --border / --surface.
export const darkChartTheme = themeFor("#e2e3e0", "#a5aab4", "#464b56", "#343841");
