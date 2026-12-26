import { describe, expect, it } from "vitest";
import {
  describeTrickleEnd,
  isTransientTrickleFailure,
  nextTrickleStep,
  TRICKLE_RETRY_DELAYS_MS,
  type TrickleFailure,
} from "@/domain/camera/trickle-delivery";

const status = (code: number): TrickleFailure => ({ kind: "status", status: code });

describe("trickle delivery: which failures are worth another try", () => {
  it.each([400, 404, 409, 412, 413, 415])("%i means the resource or fragment is refused, so delivery stops", (code) => {
    expect(isTransientTrickleFailure(status(code))).toBe(false);
    expect(nextTrickleStep(status(code), 1)).toEqual({ action: "stop", reason: { kind: "rejected", status: code } });
  });

  it.each([408, 429, 500, 502, 503, 504])("%i is a passing failure and gets a retry", (code) => {
    expect(isTransientTrickleFailure(status(code))).toBe(true);
    expect(nextTrickleStep(status(code), 1)).toEqual({ action: "retry", delayMs: 500 });
  });

  it("a network error is a passing failure", () => {
    expect(isTransientTrickleFailure({ kind: "network" })).toBe(true);
  });

  it.each([401, 403, 428, 501])("%i is not on the transient list, so it is not retried", (code) => {
    expect(nextTrickleStep(status(code), 1).action).toBe("stop");
  });
});

describe("trickle delivery: bounded backoff", () => {
  it("waits 0.5, 1, 2 and 4 seconds, then gives up", () => {
    expect(TRICKLE_RETRY_DELAYS_MS).toEqual([500, 1000, 2000, 4000]);
    const delays = [1, 2, 3, 4].map((failures) => nextTrickleStep(status(502), failures));
    expect(delays).toEqual([
      { action: "retry", delayMs: 500 },
      { action: "retry", delayMs: 1000 },
      { action: "retry", delayMs: 2000 },
      { action: "retry", delayMs: 4000 },
    ]);
    expect(nextTrickleStep(status(502), 5)).toEqual({
      action: "stop",
      reason: { kind: "exhausted", failures: 5, last: status(502) },
    });
  });

  it("names the cause in one line", () => {
    expect(describeTrickleEnd({ kind: "rejected", status: 404 })).toBe("候选地址补发被拒绝（404）");
    expect(describeTrickleEnd({ kind: "exhausted", failures: 5, last: status(502) })).toBe("候选地址补发失败（502×5）");
    expect(describeTrickleEnd({ kind: "exhausted", failures: 5, last: { kind: "network" } })).toBe("候选地址补发失败（网络错误×5）");
  });
});
