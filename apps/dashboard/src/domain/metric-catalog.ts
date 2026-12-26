import type { EnergySource } from "@/domain/energy";

export const metricCatalog = {
  grid_energy_daily: { source: "state_grid", unit: "wh", label: "国家电网日用电" },
  grid_energy_monthly: { source: "state_grid", unit: "wh", label: "国家电网月用电" },
  grid_charge_monthly: { source: "state_grid", unit: "cents", label: "国家电网月电费" },
  grid_energy_month_current: { source: "state_grid", unit: "wh", label: "国家电网本月用电" },
  grid_energy_year_current: { source: "state_grid", unit: "wh", label: "国家电网年累计用电" },
  grid_charge_year_current: { source: "state_grid", unit: "cents", label: "国家电网年累计电费" },
  grid_balance: { source: "state_grid", unit: "cents", label: "国网账户余额" },
  solar_energy_daily: { source: "xiaomi_home", unit: "wh", label: "光伏日发电" },
  solar_energy_daily_history: { source: "xiaomi_home", unit: "wh", label: "逆变器历史日发电" },
  // 发电 -- these are the inverter's output, which the household generates.
  // They read "用电" originally, which states the opposite of what they mean.
  solar_energy_today: { source: "xiaomi_home", unit: "wh", label: "逆变器今日发电" },
  solar_energy_month: { source: "xiaomi_home", unit: "wh", label: "逆变器本月发电" },
  solar_energy_monthly: { source: "xiaomi_home", unit: "wh", label: "逆变器月发电" },
  solar_power_now: { source: "xiaomi_home", unit: "w", label: "逆变器功率" },
  inverter_temperature: { source: "xiaomi_home", unit: "celsius_tenths", label: "逆变器插座温度" },
} as const satisfies Record<string, { source: EnergySource; unit: "wh" | "w" | "cents" | "celsius_tenths"; label: string }>;

export type MetricKey = keyof typeof metricCatalog;
export type PublicRealtimeMetric = "solar_power_now" | "solar_energy_today" | "solar_energy_month" | "grid_energy_month_current";

export function isPublicRealtimeMetric(metric: string): metric is PublicRealtimeMetric {
  return metric === "solar_power_now" || metric === "solar_energy_today" || metric === "solar_energy_month" || metric === "grid_energy_month_current";
}
