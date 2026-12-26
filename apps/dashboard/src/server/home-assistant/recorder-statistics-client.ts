import "server-only";

import { createConnection, createLongLivedTokenAuth } from "home-assistant-js-websocket";
import { z } from "zod";
import { HomeAssistantUnavailableError } from "@/server/home-assistant/client";

const dailyEnergyStatisticSchema = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  change: z.number().finite().nonnegative(),
}).passthrough();

const recorderResponseSchema = z.record(z.string(), z.array(dailyEnergyStatisticSchema));

export type HomeAssistantDailyEnergyStatistic = z.infer<typeof dailyEnergyStatisticSchema>;

export class HomeAssistantRecorderClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs: number,
  ) {}

  async getDailyEnergyChanges(entityId: string, startTime: Date): Promise<HomeAssistantDailyEnergyStatistic[]> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.requestDailyEnergyChanges(entityId, startTime);
      } catch {
        if (attempt === 1) throw new HomeAssistantUnavailableError("Home Assistant Recorder statistics are unavailable");
      }
    }
    throw new HomeAssistantUnavailableError("Home Assistant Recorder statistics are unavailable");
  }

  private async requestDailyEnergyChanges(entityId: string, startTime: Date): Promise<HomeAssistantDailyEnergyStatistic[]> {
    let connection: Awaited<ReturnType<typeof createConnection>> | null = null;
    let deadline: ReturnType<typeof setTimeout> | null = null;
    try {
      const timeout = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("ha_recorder_deadline")), Math.max(this.timeoutMs, 15_000));
      });
      connection = await Promise.race([
        createConnection({ auth: createLongLivedTokenAuth(this.baseUrl, this.token), setupRetry: 0 }),
        timeout,
      ]);
      const raw = await Promise.race([
        connection.sendMessagePromise({
          type: "recorder/statistics_during_period",
          start_time: startTime.toISOString(),
          statistic_ids: [entityId],
          period: "day",
          types: ["change"],
          units: { energy: "kWh" },
        }),
        timeout,
      ]);
      return recorderResponseSchema.parse(raw)[entityId] ?? [];
    } finally {
      if (deadline) clearTimeout(deadline);
      connection?.close();
    }
  }
}
