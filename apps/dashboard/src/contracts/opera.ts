import { z } from "zod";

/**
 * Public contract for the 戏曲 (opera) demo (PLAN_GO2RTC_DATA.md §2.5).
 *
 * Deliberately narrow: everything Jellyfin knows about an item (its `Path`
 * chief among them) stops at server/opera/jellyfin-client.ts. What crosses
 * this wire is only what a poster wall / player needs to draw itself --
 * matching contracts/camera-recordings.ts's own "no filename, ever" rule for
 * the same reason (§0.3① of the plan: the browser only ever learns opaque
 * DataChannel keys, never a path).
 */

export const operaTrickplaySchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  tileWidth: z.number().int().positive(),
  tileHeight: z.number().int().positive(),
  thumbnailCount: z.number().int().nonnegative(),
  /** Milliseconds between tiles, Jellyfin's own unit -- not re-derived into seconds. */
  interval: z.number().int().positive(),
}).strict();
export type OperaTrickplay = z.infer<typeof operaTrickplaySchema>;

export const operaCatalogItemSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  /** The 合集 it belongs to within its 剧种, "" when none. Items arrive in 换台 order. */
  collection: z.string(),
  overview: z.string(),
  durationSeconds: z.number().nonnegative(),
  positionSeconds: z.number().nonnegative(),
  playedPercentage: z.number().min(0).max(100),
  /** Jellyfin's own per-user favourite flag (UserData.IsFavorite): the 收藏 shelf. */
  favorite: z.boolean(),
  trickplay: operaTrickplaySchema.nullable(),
}).strict();
export type OperaCatalogItem = z.infer<typeof operaCatalogItemSchema>;

export const operaCatalogCategorySchema = z.object({
  name: z.string().min(1),
  items: z.array(operaCatalogItemSchema),
}).strict();
export type OperaCatalogCategory = z.infer<typeof operaCatalogCategorySchema>;

export const operaCatalogSchema = z.object({
  categories: z.array(operaCatalogCategorySchema),
}).strict();
export type OperaCatalog = z.infer<typeof operaCatalogSchema>;

export const operaProgressRequestSchema = z.object({
  itemId: z.string().min(1),
  positionSeconds: z.number().nonnegative(),
  event: z.enum(["start", "progress", "stop"]),
  paused: z.boolean(),
}).strict();
export type OperaProgressRequest = z.infer<typeof operaProgressRequestSchema>;
