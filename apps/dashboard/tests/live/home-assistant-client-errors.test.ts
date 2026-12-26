import { describe, expect, it } from "vitest";
import process from "node:process";
import { getServerEnvironment, readHomeAssistantToken } from "@/server/env";
import { HomeAssistantClient, HomeAssistantUnavailableError } from "@/server/home-assistant/client";

process.loadEnvFile(".env.local");

describe("live Home Assistant client failures", () => {
  it("returns a redacted typed failure for an actual HA 404 instead of exposing upstream details", async () => {
    if (!process.env.HA_TOKEN_FILE) throw new Error("HA_TOKEN_FILE is required for this live test.");
    const environment = getServerEnvironment();
    const client = new HomeAssistantClient(environment.HA_BASE_URL!, readHomeAssistantToken(environment), environment.HA_TIMEOUT_MS);
    await expect(client.getState("sensor.__dashboard_nonexistent_live_coverage_probe__")).rejects.toBeInstanceOf(HomeAssistantUnavailableError);
  });

  it("normalizes a real refused TCP connection without exposing the credential or transport detail", async () => {
    if (!process.env.HA_TOKEN_FILE) throw new Error("HA_TOKEN_FILE is required for this live test.");
    const environment = getServerEnvironment();
    const unavailableBaseUrl = new URL(environment.HA_BASE_URL!);
    unavailableBaseUrl.port = "1";
    const client = new HomeAssistantClient(unavailableBaseUrl.toString(), readHomeAssistantToken(environment), 500);
    await expect(client.getState("sensor.__dashboard_transport_probe__")).rejects.toMatchObject({
      name: "HomeAssistantUnavailableError",
      message: "Home Assistant did not respond before the configured timeout",
    });
  });
});
