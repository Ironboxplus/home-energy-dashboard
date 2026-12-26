import { describe, expect, it } from "vitest";
import { cameraDailyNarrativeSchema, cameraEventNarrativeSchema } from "@/contracts/camera-narrative";

const NOW = new Date().toISOString();

describe("cameraEventNarrativeSchema", () => {
  it("accepts a real model answer", () => {
    expect(() => cameraEventNarrativeSchema.parse({
      object_id: 2,
      event_start: NOW,
      event_end: NOW,
      summary: "有人在门口停留了几秒",
      confidence: 0.82,
      thumbnail_filename: "2_2026-09-08T01-00-00-000Z.jpg",
      model_version: "qwen3-vl-4b-q4_k_m",
      generated_at: NOW,
    })).not.toThrow();
  });

  // PLAN_CAMERA.md §5.6: a model that gave no answer stores null, never an
  // invented sentence or a fabricated confidence of 0.
  it("accepts a genuine model non-answer as null, not an invented string", () => {
    expect(() => cameraEventNarrativeSchema.parse({
      object_id: 2,
      event_start: NOW,
      event_end: NOW,
      summary: null,
      confidence: null,
      thumbnail_filename: null,
      model_version: "qwen3-vl-4b-q4_k_m",
      generated_at: NOW,
    })).not.toThrow();
  });

  it("rejects an empty-string summary -- that is a different claim from null", () => {
    expect(() => cameraEventNarrativeSchema.parse({
      object_id: 2, event_start: NOW, event_end: NOW, summary: "", confidence: null, thumbnail_filename: null, model_version: "v1", generated_at: NOW,
    })).toThrow();
  });

  // A summary can outlive its evidence frame (e.g. the copy in
  // run-narrative-batch.ps1 failed) -- that must not block storing the
  // sentence, so thumbnail_filename is nullable independently of summary.
  it("accepts a real summary with a null thumbnail_filename when the frame failed to persist", () => {
    expect(() => cameraEventNarrativeSchema.parse({
      object_id: 2, event_start: NOW, event_end: NOW, summary: "有人经过", confidence: null, thumbnail_filename: null, model_version: "v1", generated_at: NOW,
    })).not.toThrow();
  });
});

describe("cameraDailyNarrativeSchema", () => {
  it("accepts a reported quiet day (§5.7: zero events still gets a real sentence)", () => {
    expect(() => cameraDailyNarrativeSchema.parse({
      object_id: 2, date: "2026-09-08", status: "reported", summary: "今天一天没有活动。", model_version: "qwen3-vl-4b-q4_k_m", generated_at: NOW,
    })).not.toThrow();
  });

  it("accepts a fault row with a system explanation and no model_version", () => {
    expect(() => cameraDailyNarrativeSchema.parse({
      object_id: 2, date: "2026-09-08", status: "fault", summary: "今天没有任何录像文件，疑似侦测或录像链路中断。", model_version: null, generated_at: NOW,
    })).not.toThrow();
  });

  // The one property this whole table exists to guarantee: a fault can never
  // be silent, because a silent fault is indistinguishable on screen from a
  // genuinely quiet day (§5.7's named most-dangerous failure mode).
  it("rejects a fault row with no summary", () => {
    expect(() => cameraDailyNarrativeSchema.parse({
      object_id: 2, date: "2026-09-08", status: "fault", summary: null, model_version: null, generated_at: NOW,
    })).toThrow();
  });

  it("rejects a fault row that also claims a model_version -- the model never ran", () => {
    expect(() => cameraDailyNarrativeSchema.parse({
      object_id: 2, date: "2026-09-08", status: "fault", summary: "故障说明", model_version: "qwen3-vl-4b-q4_k_m", generated_at: NOW,
    })).toThrow();
  });

  it("rejects a reported row with no model_version -- can't tell what produced the sentence", () => {
    expect(() => cameraDailyNarrativeSchema.parse({
      object_id: 2, date: "2026-09-08", status: "reported", summary: "今天一天没有活动。", model_version: null, generated_at: NOW,
    })).toThrow();
  });
});
