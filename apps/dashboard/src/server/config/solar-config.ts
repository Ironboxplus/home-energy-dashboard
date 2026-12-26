import "server-only";

import { readFileSync } from "node:fs";
import { z } from "zod";

// Installation coordinates/tilt/azimuth are site-specific facts, not source
// code. They live in the same private-config family as the entity map so a
// household's approximate physical location never appears in a source file.
const solarConfigSchema = z.object({
  subject_id: z.string().min(1),
  location: z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    timezone: z.literal("Asia/Shanghai"),
  }),
  panel: z.object({
    tilt: z.number().min(0).max(90),
    azimuth: z.number().min(-180).max(180),
  }),
});

export type SolarConfig = z.infer<typeof solarConfigSchema>;

export function loadSolarConfig(filePath: string): SolarConfig {
  return solarConfigSchema.parse(JSON.parse(readFileSync(filePath, "utf8")));
}
