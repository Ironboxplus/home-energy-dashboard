import "server-only";

import { z } from "zod";
import {
  HomeAssistantEntityUnavailableError,
  HomeAssistantUnknownStateError,
} from "@/server/home-assistant/client";

// Home Assistant's own "I do not know" sentinel state strings, valid for any
// entity regardless of domain (PLAN_UI_FIX_2 §6.1/§6.2). Shared by every raw-
// state parser in both adapters (state-grid-adapter.ts, xiaomi-energy-
// adapter.ts) rather than duplicated per file, so there is exactly one
// definition of what counts as a sentinel.
const HA_SENTINEL_STATES = new Set(["unknown", "unavailable", ""]);

export function isHaSentinelState(state: string): boolean {
  return HA_SENTINEL_STATES.has(state);
}

// Deliberately tolerant: only `state` is required to be a string, everything
// else (including unit_of_measurement) is passthrough and optional. This is
// the whole point of §6.4(b) -- a live sweep of the household's own Home
// Assistant instance found 18 entities sitting in a sentinel state, and only
// 9 of those still carried `unit_of_measurement` at all. Each adapter's own
// strict, domain-specific schema requires that attribute, so parsing with it
// first would reject the other 9 with a generic ZodError before any sentinel
// check ran -- exactly the misclassification (upstream "I don't know" read as
// "bad data") this module exists to prevent. Every non-sentinel state falls
// through unaffected to the caller's own strict schema and unit check, so "a
// real value with the wrong unit is still `invalid`" is unchanged.
const rawHaStateSchema = z
  .object({
    state: z.string(),
    attributes: z
      .object({ restored: z.boolean().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

/**
 * Must be called with the *raw, unparsed* adapter input, before any strict
 * schema or unit-of-measurement check -- never by sniffing a downstream
 * exception's message, which is not a taxonomy. Throws
 * HomeAssistantUnknownStateError for exactly the three HA sentinel strings;
 * anything else (including an input so malformed it has no usable `state` at
 * all) is left alone for the caller's own schema to report.
 */
export function assertNotHaSentinelState(input: unknown): void {
  const parsed = rawHaStateSchema.safeParse(input);
  if (!parsed.success) return;
  if (parsed.data.attributes?.restored === true) {
    throw new HomeAssistantEntityUnavailableError(
      "Home Assistant has only a restored placeholder for this entity",
    );
  }
  const { state } = parsed.data;
  if (HA_SENTINEL_STATES.has(state)) {
    if (state === "unavailable") {
      throw new HomeAssistantEntityUnavailableError(
        "Home Assistant reported this entity unavailable",
      );
    }
    throw new HomeAssistantUnknownStateError(
      `Home Assistant reported its "${state || "empty"}" sentinel instead of a real reading`,
    );
  }
}
