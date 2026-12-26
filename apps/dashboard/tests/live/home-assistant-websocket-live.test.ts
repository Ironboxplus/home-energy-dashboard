import { describe, expect, it } from "vitest";
import process from "node:process";
import { createConnection, createLongLivedTokenAuth, subscribeEntities } from "home-assistant-js-websocket";
import { loadEntityMap } from "@/server/config/entity-map";
import { getServerEnvironment, readHomeAssistantToken } from "@/server/env";

process.loadEnvFile(".env.local");

describe("live official Home Assistant WebSocket contract", () => {
  it("authenticates, receives the official atomic entity snapshot, and pings without exposing raw HA data", async () => {
    if (!process.env.HA_TOKEN_FILE || !process.env.HA_BASE_URL || !process.env.DASHBOARD_ENTITY_MAP_PATH) {
      throw new Error("Live HA WebSocket test requires HA_BASE_URL, HA_TOKEN_FILE and DASHBOARD_ENTITY_MAP_PATH.");
    }
    const environment = getServerEnvironment();
    const entityMap = loadEntityMap(environment.DASHBOARD_ENTITY_MAP_PATH);
    const requested = new Set(Object.values(entityMap.entities));
    const connection = await createConnection({
      auth: createLongLivedTokenAuth(environment.HA_BASE_URL!, readHomeAssistantToken(environment)),
      setupRetry: 0,
    });
    const subscription: { current: (() => void) | null } = { current: null };
    try {
      const received = await new Promise<number>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Timed out waiting for the official initial entity snapshot")), 15_000);
        subscription.current = subscribeEntities(connection, (entities) => {
          const count = [...requested].filter((entityId) => Boolean(entities[entityId])).length;
          if (count === requested.size) {
            clearTimeout(timeout);
            resolve(count);
          }
        });
      });
      await connection.ping();
      expect(connection.connected).toBe(true);
      expect(received).toBe(requested.size);
    } finally {
      subscription.current?.();
      connection.close();
    }
  }, 30_000);
});
