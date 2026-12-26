import "server-only";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

const schema = z
  .object({
    models: z
      .array(
        z.enum([
          "gfs_global",
          "ecmwf_ifs025",
          "icon_global",
          "jma_seamless",
          "cma_grapes_global",
        ]),
      )
      .min(1)
      .max(4)
      .refine(
        (models) => new Set(models).size === models.length,
        "models must be unique",
      )
      .default(["gfs_global", "ecmwf_ifs025"]),
    air_quality: z.boolean().default(true),
    qweather: z
      .object({
        host: z.url().refine((v) => new URL(v).protocol === "https:"),
        project_id: z.string().min(1),
        key_id: z.string().min(1),
        private_key_file: z.string().min(1),
        monthly_request_limit: z
          .number()
          .int()
          .min(1)
          .max(50_000)
          .default(18_000),
      })
      .optional(),
    solar_system: z
      .object({
        capacity_kw: z.number().positive(),
        inverter_kw: z.number().positive(),
        temperature_coefficient: z.number().min(-0.02).max(0).default(-0.004),
        noct_c: z.number().min(20).max(70).default(45),
        efficiency: z.number().positive().max(1).default(0.96),
      })
      .optional(),
  })
  .strict();
export type WeatherConfig = z.infer<typeof schema>;
export function loadWeatherConfig(path: string): WeatherConfig {
  return schema.parse(
    existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {},
  );
}
