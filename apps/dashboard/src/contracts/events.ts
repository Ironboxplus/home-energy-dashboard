import { z } from "zod";
import { dashboardSnapshotSchema } from "@/contracts/dashboard";

export const streamProtocolVersion = "1.0" as const;
export const streamEventTypeSchema = z.enum(["hello", "snapshot", "measurement.updated", "source.status", "sync.status", "reset", "heartbeat"]);
export type StreamEventType = z.infer<typeof streamEventTypeSchema>;

const publicSourceSchema = z.enum(["state_grid", "xiaomi_home"]);
const publicMetricSchema = z.enum(["grid_energy_month_current", "solar_energy_today", "solar_energy_month", "solar_power_now"]);
const unitSchema = z.enum(["wh", "w", "cents"]);

export const streamEventDataSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), data: z.object({ release_id: z.string().min(1).max(128), schema_version: z.literal(streamProtocolVersion) }).strict() }),
  z.object({ type: z.literal("snapshot"), data: z.object({ dashboard: dashboardSnapshotSchema.nullable() }).strict() }),
  z.object({ type: z.literal("measurement.updated"), data: z.object({ source: publicSourceSchema, metric: publicMetricSchema, value_integer: z.number().int().safe(), unit: unitSchema, source_updated_at: z.string().datetime(), observed_at: z.string().datetime() }).strict() }),
  z.object({ type: z.literal("source.status"), data: z.object({ source: publicSourceSchema, status: z.enum(["available", "stale", "unavailable", "unknown", "delayed", "auth_required", "failed"]), observed_at: z.string().datetime(), last_success_at: z.string().datetime().nullable(), safe_error_code: z.enum(["upstream_unavailable", "invalid_measurement", "auth_invalid", "refresh_failed"]).nullable() }).strict() }),
  z.object({ type: z.literal("sync.status"), data: z.object({ status: z.enum(["idle", "running", "succeeded", "failed"]), observed_at: z.string().datetime() }).strict() }),
  z.object({ type: z.literal("reset"), data: z.object({ reason: z.enum(["epoch_changed", "replay_gap", "retention_expired"]) }).strict() }),
  z.object({ type: z.literal("heartbeat"), data: z.object({ server_time: z.string().datetime(), collector_status: z.enum(["stopped", "connecting", "authenticating", "subscribing", "live", "reconnecting", "blocked"]) }).strict() }),
]);

const envelopeBaseSchema = z.object({
  stream_protocol: z.literal(streamProtocolVersion),
  stream_epoch: z.string().min(1).max(128),
  seq: z.number().int().nonnegative(),
  event_id: z.string().min(3).max(300),
  emitted_at: z.string().datetime(),
  release_id: z.string().min(1).max(128),
});

export const streamEnvelopeSchema = z.discriminatedUnion("type", [
  envelopeBaseSchema.extend({ type: z.literal("hello"), data: z.object({ release_id: z.string().min(1).max(128), schema_version: z.literal(streamProtocolVersion) }).strict() }),
  envelopeBaseSchema.extend({ type: z.literal("snapshot"), data: z.object({ dashboard: dashboardSnapshotSchema.nullable() }).strict() }),
  envelopeBaseSchema.extend({ type: z.literal("measurement.updated"), data: z.object({ source: publicSourceSchema, metric: publicMetricSchema, value_integer: z.number().int().safe(), unit: unitSchema, source_updated_at: z.string().datetime(), observed_at: z.string().datetime() }).strict() }),
  envelopeBaseSchema.extend({ type: z.literal("source.status"), data: z.object({ source: publicSourceSchema, status: z.enum(["available", "stale", "unavailable", "unknown", "delayed", "auth_required", "failed"]), observed_at: z.string().datetime(), last_success_at: z.string().datetime().nullable(), safe_error_code: z.enum(["upstream_unavailable", "invalid_measurement", "auth_invalid", "refresh_failed"]).nullable() }).strict() }),
  envelopeBaseSchema.extend({ type: z.literal("sync.status"), data: z.object({ status: z.enum(["idle", "running", "succeeded", "failed"]), observed_at: z.string().datetime() }).strict() }),
  envelopeBaseSchema.extend({ type: z.literal("reset"), data: z.object({ reason: z.enum(["epoch_changed", "replay_gap", "retention_expired"]) }).strict() }),
  envelopeBaseSchema.extend({ type: z.literal("heartbeat"), data: z.object({ server_time: z.string().datetime(), collector_status: z.enum(["stopped", "connecting", "authenticating", "subscribing", "live", "reconnecting", "blocked"]) }).strict() }),
]);
export type StreamEventData = z.infer<typeof streamEventDataSchema>;
export type StreamEnvelope = {
  stream_protocol: "1.0";
  stream_epoch: string;
  seq: number;
  event_id: string;
  emitted_at: string;
  release_id: string;
} & StreamEventData;
export type StreamEventDataByType<T extends StreamEventType> = Extract<StreamEventData, { type: T }>["data"];
