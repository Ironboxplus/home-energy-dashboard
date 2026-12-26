import { describe, expect, it } from "vitest";
import { buildPowerLineOption, buildPowerMiniOption } from "@/features/energy/energy-chart-options";

describe("energy domain chart options", () => {
  it("uses only observed power points, a stable identity, and no fabricated interval data", () => {
    const option = buildPowerLineOption([
      { observedAt: "2026-08-31T00:00:00.000Z", valueInteger: 0 },
      { observedAt: "2026-08-31T00:04:00.000Z", valueInteger: 86 },
    ], false);
    expect(option.series[0]?.id).toBe("solar-power-samples");
    expect(option.series[0]?.data).toEqual([
      ["2026-08-31T00:00:00.000Z", 0],
      ["2026-08-31T00:04:00.000Z", 86],
    ]);
    expect(option.series[0]?.markPoint).toMatchObject({ data: [{ type: "max", name: "峰值" }, { type: "min", name: "低点" }] });
    expect(option.animationDurationUpdate).toBeGreaterThan(0);
  });

  // PLAN_UI_FIX_5 §2.4: night shading is an opt-in third argument -- a chart
  // with no night segments (e.g. a window with no daylight data at all) must
  // not carry a markArea key for ECharts to render nothing from.
  it("carries no markArea when there are no night segments", () => {
    const option = buildPowerLineOption([{ observedAt: "2026-08-31T00:00:00.000Z", valueInteger: 0 }], false);
    expect(option.series[0]).not.toHaveProperty("markArea");
  });

  it("renders each night segment as a markArea pair keyed to the xAxis", () => {
    const option = buildPowerLineOption(
      [{ observedAt: "2026-08-31T00:00:00.000Z", valueInteger: 0 }],
      false,
      [["2026-08-30T10:41:00.000Z", "2026-08-30T21:52:00.000Z"]],
    );
    expect(option.series[0]?.markArea).toMatchObject({
      data: [[{ xAxis: "2026-08-30T10:41:00.000Z" }, { xAxis: "2026-08-30T21:52:00.000Z" }]],
    });
  });

  // PLAN_UI_FIX_5 §2.4 follow-up: a household reported the night band as
  // invisible in practice at the original 0.14 alpha with no border, sitting
  // under the line's own low-alpha area fill. Pinning the actual numbers here
  // is what stops the next edit from quietly drifting this back toward
  // invisible; the real rendered contrast on a screen is not something this
  // headless suite can confirm (see report to the team lead).
  it("shades night at a visibly higher alpha than the original 0.14, with an explicit border for a crisp edge", () => {
    const option = buildPowerLineOption(
      [{ observedAt: "2026-08-31T00:00:00.000Z", valueInteger: 0 }],
      false,
      [["2026-08-30T10:41:00.000Z", "2026-08-30T21:52:00.000Z"]],
    );
    const markArea = option.series[0]?.markArea as { itemStyle: { color: string; borderColor: string; borderWidth: number } };
    const fillAlpha = Number(/([\d.]+)\)$/.exec(markArea.itemStyle.color)?.[1]);
    const borderAlpha = Number(/([\d.]+)\)$/.exec(markArea.itemStyle.borderColor)?.[1]);
    expect(fillAlpha).toBeGreaterThan(0.14);
    expect(fillAlpha).toBeLessThan(0.5); // must not read as an opaque block over the curve
    expect(borderAlpha).toBeGreaterThan(fillAlpha); // the edge itself must be more assertive than the fill
    expect(markArea.itemStyle.borderWidth).toBeGreaterThan(0);
  });

  describe("buildPowerMiniOption (the overview card's mini chart)", () => {
    it("plots on a time axis (not the category axis buildMiniTrendOption uses) so markArea has a coordinate to anchor to", () => {
      const option = buildPowerMiniOption([{ observedAt: "2026-08-31T00:00:00.000Z", valueInteger: 12 }], [], false);
      expect(option.xAxis).toMatchObject({ type: "time" });
      expect(option.series[0]?.data).toEqual([["2026-08-31T00:00:00.000Z", 12]]);
    });

    it("carries no markArea when there are no night segments", () => {
      const option = buildPowerMiniOption([{ observedAt: "2026-08-31T00:00:00.000Z", valueInteger: 12 }], [], false);
      expect(option.series[0]).not.toHaveProperty("markArea");
    });

    it("shades the exact same night-segment styling as the detail chart's buildPowerLineOption -- one shared definition, not two", () => {
      const segments: Array<[string, string]> = [["2026-08-30T10:41:00.000Z", "2026-08-30T21:52:00.000Z"]];
      const mini = buildPowerMiniOption([{ observedAt: "2026-08-31T00:00:00.000Z", valueInteger: 12 }], segments, false);
      const detail = buildPowerLineOption([{ observedAt: "2026-08-31T00:00:00.000Z", valueInteger: 12 }], false, segments);
      expect(mini.series[0]?.markArea).toEqual(detail.series[0]?.markArea);
    });
  });
});
