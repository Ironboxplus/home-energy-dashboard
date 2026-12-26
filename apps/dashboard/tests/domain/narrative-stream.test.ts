import { describe, expect, it } from "vitest";
import type { CameraNarrativeStreamChange } from "@/contracts/camera-narrative";
import {
  applyNarrativeStreamChanges,
  budgetWaitSeconds,
  firstTokenSeconds,
  NARRATIVE_STREAM_KEEP_FINISHED,
  outputTokensPerSecond,
} from "@/domain/camera/narrative-stream";

const T = 1_791_312_440_000;

function change(id: number, overrides: Partial<CameraNarrativeStreamChange> = {}): CameraNarrativeStreamChange {
  return {
    id, kind: "segment", subject_start: "2026-10-06T10:00:00.000Z", frames: 22, state: "waiting",
    opened_at: T, sent_at: null, first_token_at: null, updated_at: T,
    prompt_tokens: null, completion_tokens: null, text_offset: 0, text: "", ...overrides,
  };
}

describe("applyNarrativeStreamChanges", () => {
  it("appends a slice at the current end, replaces at offset 0, and ignores a gap", () => {
    let requests = applyNarrativeStreamChanges([], [change(1, { state: "streaming", text: "一名" })]);
    requests = applyNarrativeStreamChanges(requests, [change(1, { state: "streaming", text_offset: 2, text: "男子" })]);
    expect(requests[0]!.text).toBe("一名男子");
    requests = applyNarrativeStreamChanges(requests, [change(1, { state: "streaming", text_offset: 9, text: "丢了中间" })]);
    expect(requests[0]!.text).toBe("一名男子");
    requests = applyNarrativeStreamChanges(requests, [change(1, { state: "waiting", text_offset: 0, text: "" })]);
    expect(requests[0]!.text).toBe("");
  });

  it("lists in-flight requests newest recording first, then the newest finished ones", () => {
    const requests = applyNarrativeStreamChanges([], [
      change(1, { state: "done", updated_at: T + 1 }),
      change(2, { state: "waiting", subject_start: "2026-10-06T09:00:00.000Z" }),
      change(3, { state: "streaming", subject_start: "2026-10-06T11:00:00.000Z" }),
      change(4, { state: "failed", updated_at: T + 2 }),
    ]);
    expect(requests.map((request) => request.id)).toEqual([3, 2, 4, 1]);
  });

  it("keeps only the newest finished requests", () => {
    const changes = Array.from({ length: NARRATIVE_STREAM_KEEP_FINISHED + 5 }, (_, i) => change(i + 1, { state: "done", updated_at: T + i }));
    const requests = applyNarrativeStreamChanges([], changes);
    expect(requests).toHaveLength(NARRATIVE_STREAM_KEEP_FINISHED);
    expect(requests[0]!.id).toBe(NARRATIVE_STREAM_KEEP_FINISHED + 5);
  });
});

describe("request timings", () => {
  // The real stream probed 2026-10-07: first token 0.43 s after sending,
  // 16 tokens by 1.04 s -- 15 tokens in 0.61 s.
  const [request] = applyNarrativeStreamChanges([], [change(1, {
    state: "done", opened_at: T, sent_at: T + 2_000, first_token_at: T + 2_430, updated_at: T + 3_040, completion_tokens: 16, text: "x",
  })]);

  it("measures output speed from the first token on", () => {
    expect(outputTokensPerSecond(request!)).toBeCloseTo(15 / 0.61, 5);
  });

  it("splits the wait for budget from the wait for the first token", () => {
    expect(budgetWaitSeconds(request!)).toBe(2);
    expect(firstTokenSeconds(request!)).toBeCloseTo(0.43, 5);
  });

  it("has no speed before two tokens", () => {
    const [early] = applyNarrativeStreamChanges([], [change(2, { state: "streaming", first_token_at: T, updated_at: T, completion_tokens: 1 })]);
    expect(outputTokensPerSecond(early!)).toBeNull();
  });
});
