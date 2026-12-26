import "server-only";

import { currentRequestDurationMs, requestResponseHeaders, runWithRequestContext } from "@/server/observability/request-context";
import { recordObservedDuration } from "@/server/observability/timing";

export async function withPublicRequestContext(operation: () => Promise<Response>): Promise<Response> {
  return runWithRequestContext(async () => {
    const response = await operation();
    for (const [name, value] of requestResponseHeaders()) response.headers.set(name, value);
    recordObservedDuration({
      component: "api",
      outcome: response.status >= 500 ? "failure" : response.status >= 400 ? "degraded" : "success",
      durationMs: currentRequestDurationMs() ?? 0,
    });
    return response;
  });
}
