import "server-only";

import { NextResponse } from "next/server";
import { operaCatalogSchema, type OperaCatalog, type OperaCatalogItem } from "@/contracts/opera";
import { apiError } from "@/server/http/api-response";
import { requireCameraAccess } from "@/server/http/camera-access";
import { withPublicRequestContext } from "@/server/http/route-context";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { getJellyfinConfig, JellyfinClient, JellyfinUnavailableError, type JellyfinCatalogItem } from "@/server/opera/jellyfin-client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The 戏曲 demo's catalog (PLAN_GO2RTC_DATA.md §2.5). Deliberately thin: this
 * server never hands the browser a Path, a trickplay tile's on-disk location,
 * or anything else server/opera/jellyfin-client.ts knows -- only the fields
 * contracts/opera.ts's operaCatalogSchema names. "Continue watching" is not a
 * separate field here; the browser derives it from `positionSeconds > 0`
 * across every category, same shape the timeline already uses for its own
 * client-side grouping.
 */
export async function GET(request: Request) {
  return withPublicRequestContext(async () => {
    const id = requireCurrentRequestId();
    const denied = requireCameraAccess(request, id);
    if (denied) return denied;
    return serveOperaCatalog(id);
  });
}

export async function serveOperaCatalog(id: string): Promise<Response> {
  const config = getJellyfinConfig();
  if (!config) {
    return apiError("upstream_unavailable", "戏曲服务暂时不可用。", id, 503);
  }
  let items: JellyfinCatalogItem[];
  try {
    items = await new JellyfinClient(config).listCatalog();
  } catch (error) {
    if (error instanceof JellyfinUnavailableError) return apiError("upstream_unavailable", "戏曲服务暂时不可用。", id, 503);
    throw error;
  }
  const body: OperaCatalog = operaCatalogSchema.parse({ categories: groupByCategory(items) });
  return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
}

function groupByCategory(items: readonly JellyfinCatalogItem[]): OperaCatalog["categories"] {
  const byCategory = new Map<string, OperaCatalogItem[]>();
  for (const item of items) {
    const list = byCategory.get(item.categoryName) ?? [];
    list.push({
      id: item.id,
      title: item.title,
      collection: item.collection,
      overview: item.overview,
      durationSeconds: item.durationSeconds,
      positionSeconds: item.positionSeconds,
      playedPercentage: item.playedPercentage,
      favorite: item.favorite,
      trickplay: item.trickplay,
    });
    byCategory.set(item.categoryName, list);
  }
  return [...byCategory.entries()].map(([name, categoryItems]) => ({ name, items: categoryItems }));
}
