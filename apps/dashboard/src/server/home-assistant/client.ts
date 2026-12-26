import "server-only";

import { z } from "zod";

const haStateResponseSchema = z.object({
  entity_id: z.string(),
  state: z.string(),
  attributes: z.record(z.string(), z.unknown()),
  last_updated: z.string(),
}).passthrough();

// Home Assistant's history API sends the first state in full, then may compact
// later unchanged fields from the same entity. This is the documented REST
// response shape when it can avoid repeating entity_id and attributes.
const historyStateResponseSchema = z.object({
  entity_id: z.string().optional(),
  state: z.string(),
  attributes: z.record(z.string(), z.unknown()).optional(),
  last_updated: z.string().optional(),
  last_changed: z.string().optional(),
}).passthrough();

const historyResponseSchema = z.array(z.array(historyStateResponseSchema));

export class HomeAssistantUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HomeAssistantUnavailableError";
  }
}

class HomeAssistantTransportError extends HomeAssistantUnavailableError {}

/**
 * Home Assistant explicitly saying "I do not know this entity's value right
 * now" (the `unknown`/`unavailable`/empty state string), as distinct from a
 * genuinely bad reading -- wrong unit, malformed number (PLAN_UI_FIX_2 §6.1/
 * §6.2). Sits alongside HomeAssistantUnavailableError (HA unreachable) and a
 * plain adapter Error (a real parse failure): three different upstream facts
 * that must not collapse into one "invalid" bucket. Thrown by the adapter
 * layer, which is the only place that has both the raw state string and
 * knows what a sentinel looks like -- never inferred from an exception
 * message elsewhere, since matching on wording is not a taxonomy.
 */
export class HomeAssistantUnknownStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HomeAssistantUnknownStateError";
  }
}

/** HA knows the entity but explicitly reports it offline/unavailable. */
export class HomeAssistantEntityUnavailableError extends HomeAssistantUnknownStateError {
  constructor(message: string) {
    super(message);
    this.name = "HomeAssistantEntityUnavailableError";
  }
}

export class HomeAssistantClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs: number,
  ) {}

  async getState(entityId: string): Promise<unknown> {
    return this.request(`/api/states/${encodeURIComponent(entityId)}`, haStateResponseSchema);
  }

  async getHistory(entityId: string, start: Date): Promise<unknown[]> {
    const query = new URLSearchParams({ filter_entity_id: entityId, minimal_response: "false" });
    const result = await this.request(`/api/history/period/${encodeURIComponent(start.toISOString())}?${query.toString()}`, historyResponseSchema);
    const history = result[0] ?? [];
    let previous: z.infer<typeof haStateResponseSchema> | null = null;
    return history.map((entry) => {
      const entity = entry.entity_id ?? previous?.entity_id;
      const attributes = entry.attributes ?? previous?.attributes;
      const updatedAt = entry.last_updated ?? entry.last_changed;
      if (!entity || !attributes || !updatedAt) {
        throw new HomeAssistantUnavailableError("Home Assistant returned an incomplete history response");
      }
      previous = haStateResponseSchema.parse({
        ...entry,
        entity_id: entity,
        attributes,
        last_updated: updatedAt,
      });
      return previous;
    });
  }

  private async request<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.requestOnce(path, schema);
      } catch (error) {
        if (!(error instanceof HomeAssistantTransportError) || attempt === 1) {
          throw error;
        }
      }
    }
    throw new HomeAssistantUnavailableError("Home Assistant request exhausted its retry budget");
  }

  private async requestOnce<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(new URL(path, this.baseUrl), {
        headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json" },
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new HomeAssistantUnavailableError(`Home Assistant returned HTTP ${response.status}`);
      }
      return schema.parse(await response.json());
    } catch (error) {
      if (error instanceof HomeAssistantUnavailableError || error instanceof z.ZodError) {
        throw error;
      }
      throw new HomeAssistantTransportError("Home Assistant did not respond before the configured timeout");
    } finally {
      clearTimeout(timer);
    }
  }
}
