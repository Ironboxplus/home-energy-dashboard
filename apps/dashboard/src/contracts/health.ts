import { z } from "zod";

export const healthComponentSchema = z.object({
  name: z.enum(["database", "migrations", "collector", "observability"]),
  status: z.enum(["ok", "degraded", "unavailable"]),
}).strict();

export const healthResponseSchema = z.object({
  schema_version: z.literal("1.0"),
  status: z.enum(["live", "ready", "degraded"]),
  checked_at: z.string().datetime(),
  components: z.array(healthComponentSchema),
}).strict();

export type HealthResponse = z.infer<typeof healthResponseSchema>;
