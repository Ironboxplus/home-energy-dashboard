import { apiError } from "@/server/http/api-response";
import { requireCurrentRequestId } from "@/server/observability/request-context";
import { withPublicRequestContext } from "@/server/http/route-context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  return withPublicRequestContext(async () => apiError("pairing_disabled", "家庭能源看板已改为公开只读，无需配对。", requireCurrentRequestId(), 410));
}
