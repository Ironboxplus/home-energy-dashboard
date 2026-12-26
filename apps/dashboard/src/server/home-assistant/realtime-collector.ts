import "server-only";

import { ERR_INVALID_AUTH, createConnection, createLongLivedTokenAuth, subscribeEntities, type Connection, type UnsubscribeFunc } from "home-assistant-js-websocket";
import type { CollectorStatus } from "@/domain/health";
import type { ServerEnvironment } from "@/server/env";
import { readHomeAssistantToken } from "@/server/env";
import type { RealtimeIngestionService } from "@/server/ingestion/realtime-ingestion";
import type { EventBroker } from "@/server/events/event-broker";
import { logSafe } from "@/server/observability/logger";
import { recordObservedDurationSince } from "@/server/observability/timing";
import { refreshEnergyData } from "@/server/services/refresh-energy-data";

export class HomeAssistantRealtimeCollector {
  #status: CollectorStatus = "stopped";
  #connection: Connection | null = null;
  #unsubscribe: UnsubscribeFunc | null = null;
  #pingTimer: ReturnType<typeof setInterval> | null = null;
  #reconcileTimer: ReturnType<typeof setInterval> | null = null;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #retryAttempt = 0;
  #started = false;
  #reconcileTask: Promise<void> | null = null;

  constructor(private readonly environment: ServerEnvironment, private readonly ingestion: RealtimeIngestionService, private readonly broker: EventBroker) {}

  get status(): CollectorStatus { return this.#status; }

  start(): void {
    if (this.#started || this.environment.REALTIME_ENABLED !== "1") return;
    this.#started = true;
    void this.connect();
  }

  async stop(): Promise<void> {
    this.#started = false;
    if (this.#pingTimer) clearInterval(this.#pingTimer);
    if (this.#reconcileTimer) clearInterval(this.#reconcileTimer);
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#pingTimer = this.#reconcileTimer = this.#retryTimer = null;
    await this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#connection?.close();
    this.#connection = null;
    await this.#reconcileTask;
    await this.ingestion.drain();
    this.transition("stopped", "success");
  }

  private async connect(): Promise<void> {
    if (!this.#started || this.#status === "blocked") return;
    const startedAt = Date.now();
    this.transition("connecting", "success");
    try {
      this.transition("authenticating", "success");
      const auth = createLongLivedTokenAuth(this.environment.HA_BASE_URL ?? "", readHomeAssistantToken(this.environment));
      const connection = await createConnection({ auth, setupRetry: 0 });
      this.#connection = connection;
      connection.addEventListener("disconnected", () => this.transition("reconnecting", "degraded"));
      connection.addEventListener("reconnect-error", (_connection, error) => {
        if (error === ERR_INVALID_AUTH) {
          connection.close();
          this.transition("blocked", "failure", "auth_invalid");
        }
      });
      connection.addEventListener("ready", () => {
        this.#retryAttempt = 0;
        this.transition("live", "success");
        void this.reconcile();
      });
      this.transition("subscribing", "success");
      this.#unsubscribe = subscribeEntities(connection, (entities) => this.ingestion.accept(entities));
      this.#retryAttempt = 0;
      this.transition("live", "success");
      this.startTimers();
      void this.reconcile();
      recordObservedDurationSince("ha_websocket", "success", startedAt);
    } catch (error) {
      if (error === ERR_INVALID_AUTH) {
        this.transition("blocked", "failure", "auth_invalid");
        recordObservedDurationSince("ha_websocket", "failure", startedAt);
        return;
      }
      this.transition("reconnecting", "degraded", "upstream_unavailable");
      recordObservedDurationSince("ha_websocket", "degraded", startedAt);
      this.scheduleRetry();
    }
  }

  private startTimers(): void {
    if (!this.#pingTimer) this.#pingTimer = setInterval(() => { void this.ping(); }, 30_000);
    if (!this.#reconcileTimer) this.#reconcileTimer = setInterval(() => { void this.reconcile(); }, this.environment.REALTIME_RECONCILE_SECONDS * 1_000);
  }

  private async ping(): Promise<void> {
    const connection = this.#connection;
    if (!connection || !connection.connected || this.#status === "blocked") return;
    let deadline: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        connection.ping(),
        new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("ping_deadline")), 10_000); }),
      ]);
    } catch {
      connection.reconnect(true);
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  private reconcile(): Promise<void> {
    if (this.#status !== "live") return Promise.resolve();
    if (this.#reconcileTask) return this.#reconcileTask;
    this.#reconcileTask = (async () => {
      const observedAt = new Date().toISOString();
      this.broker.publish("sync.status", { status: "running", observed_at: observedAt });
      try {
        const result = await refreshEnergyData();
        for (const source of result.sourceStatuses) {
          this.broker.publish("source.status", { source: source.source, status: source.status, observed_at: source.observedAt, last_success_at: source.lastSuccessAt, safe_error_code: source.safeErrorCode as "upstream_unavailable" | "invalid_measurement" | "auth_invalid" | "refresh_failed" | null });
        }
        this.broker.publish("sync.status", { status: "succeeded", observed_at: new Date().toISOString() });
      } catch {
        this.broker.publish("sync.status", { status: "failed", observed_at: new Date().toISOString() });
        logSafe({ event: "ha.reconcile", component: "refresh", outcome: "degraded", safe_error_code: "upstream_unavailable" });
      }
    })().finally(() => { this.#reconcileTask = null; });
    return this.#reconcileTask;
  }

  private scheduleRetry(): void {
    if (!this.#started || this.#status === "blocked" || this.#retryTimer) return;
    const base = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000][Math.min(this.#retryAttempt, 5)]!;
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.#retryAttempt += 1;
    this.#retryTimer = setTimeout(() => { this.#retryTimer = null; void this.connect(); }, delay);
  }

  private transition(status: CollectorStatus, outcome: "success" | "failure" | "degraded", safeErrorCode?: "auth_invalid" | "upstream_unavailable"): void {
    this.#status = status;
    logSafe({ event: "ha.collector", component: "ha_websocket", outcome, safe_error_code: safeErrorCode });
  }
}
