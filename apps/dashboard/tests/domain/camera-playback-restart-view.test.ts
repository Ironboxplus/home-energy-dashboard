import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { viewOnPlaybackRestart } from "@/domain/camera/media-loading-status";

const PLAYER_SOURCE = readFileSync(fileURLToPath(new URL("../../src/features/camera/components/camera-playback-player.tsx", import.meta.url)), "utf8");

describe("viewOnPlaybackRestart (M7)", () => {
  it("turns a finished run into an honest loading state the moment a new stream starts", () => {
    expect(viewOnPlaybackRestart({ kind: "ended" }, 1_234)).toEqual({ kind: "connecting", step: "awaiting-first-frame", startedAt: 1_234 });
  });

  it("leaves every other view alone: a seek while playing keeps its controls, an error keeps its message", () => {
    const playing = { kind: "playing" } as const;
    const failed = { kind: "failed", message: "x" } as const;
    const connecting = { kind: "connecting", step: "opening-channel", startedAt: 1 } as const;
    expect(viewOnPlaybackRestart(playing, 5)).toBe(playing);
    expect(viewOnPlaybackRestart(failed, 5)).toBe(failed);
    expect(viewOnPlaybackRestart(connecting, 5)).toBe(connecting);
  });

  it("is what CameraPlaybackPlayer.begin() applies, so 改倍速 / 从头再看 / 拖动 from 「已播完」 all leave the ended overlay", () => {
    const begin = PLAYER_SOURCE.slice(PLAYER_SOURCE.indexOf("const begin = useCallback("), PLAYER_SOURCE.indexOf("const fail = useCallback("));
    expect(begin).toMatch(/setView\(\(current\) => viewOnPlaybackRestart\(current, Date\.now\(\)\)\)/);
    expect(begin.indexOf("viewOnPlaybackRestart")).toBeLessThan(begin.indexOf("player.current.restart("));
  });
});
