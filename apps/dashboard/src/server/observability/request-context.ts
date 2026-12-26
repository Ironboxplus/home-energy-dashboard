import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

type RequestContext = { requestId: string; startedAt: number; timings: Map<"app" | "db" | "ha", number> };
const context = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(operation: () => T): T {
  return context.run({ requestId: randomUUID(), startedAt: performance.now(), timings: new Map() }, operation);
}

export function currentRequestContext(): RequestContext | null {
  return context.getStore() ?? null;
}

export function currentRequestId(): string | null {
  return context.getStore()?.requestId ?? null;
}

export function requireCurrentRequestId(): string {
  const requestId = currentRequestId();
  if (!requestId) throw new Error("Request context is not active");
  return requestId;
}

export function addRequestTiming(part: "app" | "db" | "ha", durationMs: number): void {
  const active = context.getStore();
  if (!active || !Number.isFinite(durationMs) || durationMs < 0) return;
  active.timings.set(part, (active.timings.get(part) ?? 0) + durationMs);
}

export function requestResponseHeaders(): Headers {
  const active = context.getStore();
  const headers = new Headers();
  if (!active) return headers;
  const app = Math.max(0, performance.now() - active.startedAt);
  const db = active.timings.get("db") ?? 0;
  const ha = active.timings.get("ha") ?? 0;
  headers.set("X-Request-Id", active.requestId);
  headers.set("Server-Timing", `app;dur=${app.toFixed(1)}, db;dur=${db.toFixed(1)}, ha;dur=${ha.toFixed(1)}`);
  return headers;
}

export function currentRequestDurationMs(): number | null {
  const active = context.getStore();
  return active ? Math.max(0, performance.now() - active.startedAt) : null;
}
