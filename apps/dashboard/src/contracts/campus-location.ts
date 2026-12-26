import { z } from "zod";

export const locationPresenceSchema = z.enum(["in_campus", "at_home", "off_campus"]);
export type LocationPresenceContract = z.infer<typeof locationPresenceSchema>;

export const locationFreshnessSchema = z.enum(["live", "recent", "stale"]);
export type LocationFreshnessContract = z.infer<typeof locationFreshnessSchema>;

export const campusLocationPointSchema = z.object({
  presence: locationPresenceSchema,
  headline: z.string().min(1),
  detail: z.string().nullable(),
  freshness: locationFreshnessSchema,
  campus_x: z.number().finite(),
  campus_y: z.number().finite(),
  campus_z: z.number().finite(),
  in_campus: z.boolean(),
  place_name: z.string().nullable(),
  place_distance_m: z.number().nonnegative().nullable(),
  inside_building: z.boolean(),
  gps_accuracy_m: z.number().nonnegative().nullable(),
  speed_mps: z.number().nonnegative().nullable(),
  course_deg: z.number().min(0).max(360).nullable(),
  battery_pct: z.number().int().min(0).max(100).nullable(),
  battery_state: z.string().nullable(),
  geocoded_label: z.string().nullable(),
  campus_distance_m: z.number().nonnegative(),
  home_distance_m: z.number().nonnegative().nullable(),
  source_updated_at: z.string().datetime(),
}).strict();
export type CampusLocationPoint = z.infer<typeof campusLocationPointSchema>;

export const campusLocationTrailPointSchema = z.object({
  campus_x: z.number().finite(),
  campus_y: z.number().finite(),
  campus_z: z.number().finite(),
  source_updated_at: z.string().datetime(),
}).strict();
export type CampusLocationTrailPoint = z.infer<typeof campusLocationTrailPointSchema>;

export const campusLocationSnapshotSchema = z.object({
  configured: z.boolean(),
  sharing_paused: z.boolean(),
  can_manage_sharing: z.boolean(),
  generated_at: z.string().datetime(),
  current: campusLocationPointSchema.nullable(),
  trail: z.array(campusLocationTrailPointSchema),
}).strict();
export type CampusLocationSnapshot = z.infer<typeof campusLocationSnapshotSchema>;

export const campusLocationSharingRequestSchema = z.object({
  paused: z.boolean(),
}).strict();
export type CampusLocationSharingRequest = z.infer<typeof campusLocationSharingRequestSchema>;
