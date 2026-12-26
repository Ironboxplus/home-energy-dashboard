import { describe, expect, it } from "vitest";
import { cameraDetectionDayIngestSchema, cameraDetectionMarkIngestSchema, cameraDetectionMarkSchema, overlapsShanghaiNight } from "@/contracts/camera-detections";

const mark = {
  start: "2026-10-08T14:00:00.000Z", end: "2026-10-08T14:00:30.000Z", instant: "2026-10-08T14:00:10.000Z",
  patterns: ["person", "person_night"], reason: "夜间有人", confidence: 0.88, frame_filename: "yolo_2_2026-10-08T14-00-10-000Z.jpg",
};
const day = {
  object_id: 2, day_start: "2026-10-07T16:00:00.000Z", day_end: "2026-10-08T16:00:00.000Z", model_version: "yolo11n-736x1280-13e3ffae+rules-v1", marks: [mark],
};

describe("camera detection contract", () => {
  it("accepts what the YOLO marker writes", () => {
    expect(cameraDetectionDayIngestSchema.safeParse(day).success).toBe(true);
    expect(cameraDetectionDayIngestSchema.safeParse({ ...day, marks: [] }).success).toBe(true);
  });

  it("allows exactly the three person patterns -- there is no vehicle pattern", () => {
    // `mark` is 30 s long at 22:00 Shanghai: a night mark, too short to linger; the long one lingers too.
    const longMark = { ...mark, end: "2026-10-08T14:02:00.000Z" };
    for (const patterns of [["person"], ["person", "person_night"]]) {
      expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, patterns }).success).toBe(true);
    }
    for (const patterns of [["person", "person_linger"], ["person", "person_linger", "person_night"]]) {
      expect(cameraDetectionMarkIngestSchema.safeParse({ ...longMark, patterns }).success).toBe(true);
    }
    expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, patterns: ["person", "vehicle"] }).success).toBe(false);
    expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, patterns: ["vehicle"] }).success).toBe(false);
    expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, patterns: [] }).success).toBe(false);
    expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, patterns: ["person_night"] }).success).toBe(false);
    expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, patterns: ["person", "person"] }).success).toBe(false);
  });

  it("refuses a pattern that is not true of the episode (linger < 60 s, night outside 22:00-06:00 Shanghai)", () => {
    const at = (start: string, seconds: number, patterns: string[]) => {
      const startMs = Date.parse(start);
      return { ...mark, start, end: new Date(startMs + seconds * 1000).toISOString(), instant: start, patterns };
    };
    // linger: exactly 60 s is enough, 59 s is not
    expect(cameraDetectionMarkIngestSchema.safeParse(at("2026-10-08T02:00:00.000Z", 60, ["person", "person_linger"])).success).toBe(true);
    expect(cameraDetectionMarkIngestSchema.safeParse(at("2026-10-08T02:00:00.000Z", 59, ["person", "person_linger"])).success).toBe(false);
    // night: 17:29 and 08:42 Shanghai (the screenshots' wrong seeds) are daytime
    expect(cameraDetectionMarkIngestSchema.safeParse(at("2026-10-08T09:29:00.000Z", 120, ["person", "person_night"])).success).toBe(false);
    expect(cameraDetectionMarkIngestSchema.safeParse(at("2026-10-08T00:42:00.000Z", 120, ["person", "person_night"])).success).toBe(false);
    // 22:00 and 05:59 Shanghai count; 06:00 sharp and 21:59:59 do not
    expect(cameraDetectionMarkIngestSchema.safeParse(at("2026-10-08T14:00:00.000Z", 5, ["person", "person_night"])).success).toBe(true);
    expect(cameraDetectionMarkIngestSchema.safeParse(at("2026-10-07T21:59:00.000Z", 5, ["person", "person_night"])).success).toBe(true);
    expect(cameraDetectionMarkIngestSchema.safeParse(at("2026-10-07T22:00:00.000Z", 5, ["person", "person_night"])).success).toBe(false);
    expect(cameraDetectionMarkIngestSchema.safeParse(at("2026-10-08T13:59:54.000Z", 5, ["person", "person_night"])).success).toBe(false);
    // an episode that begins before 22:00 and runs into it is a night episode
    expect(cameraDetectionMarkIngestSchema.safeParse(at("2026-10-08T13:59:00.000Z", 120, ["person", "person_night"])).success).toBe(true);
    // the same label-free marks are fine
    expect(cameraDetectionMarkIngestSchema.safeParse(at("2026-10-08T09:29:00.000Z", 5, ["person"])).success).toBe(true);
  });

  it("overlapsShanghaiNight agrees with the marker's rule across midnight and over a whole day", () => {
    const ms = (iso: string) => Date.parse(iso);
    expect(overlapsShanghaiNight(ms("2026-10-08T15:59:00.000Z"), ms("2026-10-08T16:01:00.000Z"))).toBe(true);   // 23:59 -> 00:01
    expect(overlapsShanghaiNight(ms("2026-10-08T00:00:00.000Z"), ms("2026-10-08T13:00:00.000Z"))).toBe(false);  // 08:00 -> 21:00
    expect(overlapsShanghaiNight(ms("2026-10-08T00:00:00.000Z"), ms("2026-10-08T14:00:00.000Z"))).toBe(true);   // reaches 22:00
    expect(overlapsShanghaiNight(ms("2026-10-07T00:00:00.000Z"), ms("2026-10-09T00:00:00.000Z"))).toBe(true);   // a two-day span
  });

  it("limits the reason to 80 characters and refuses an empty one", () => {
    expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, reason: "有".repeat(80) }).success).toBe(true);
    expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, reason: "有".repeat(81) }).success).toBe(false);
    expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, reason: "" }).success).toBe(false);
  });

  it("is strict: an unknown field is an error, at the mark and at the day", () => {
    expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, extra: 1 }).success).toBe(false);
    expect(cameraDetectionDayIngestSchema.safeParse({ ...day, extra: 1 }).success).toBe(false);
  });

  it("bounds the confidence to 0..1", () => {
    expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, confidence: 1.01 }).success).toBe(false);
    expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, confidence: -0.01 }).success).toBe(false);
  });

  it("requires a coherent span: end >= start and the instant inside it", () => {
    expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, end: "2026-10-08T13:59:59.000Z" }).success).toBe(false);
    expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, instant: "2026-10-08T14:00:31.000Z" }).success).toBe(false);
    expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, instant: "2026-10-08T13:59:59.000Z" }).success).toBe(false);
  });

  it("refuses a frame name that is a path", () => {
    for (const frame_filename of ["../x.jpg", "a/b.jpg", "a\\b.jpg", "", "C:\\x.jpg"]) {
      expect(cameraDetectionMarkIngestSchema.safeParse({ ...mark, frame_filename }).success).toBe(false);
    }
  });

  it("refuses a mark that starts outside the day it is written for, and a duplicate start", () => {
    expect(cameraDetectionDayIngestSchema.safeParse({ ...day, marks: [{ ...mark, start: "2026-10-08T16:00:00.000Z", end: "2026-10-08T16:00:10.000Z", instant: "2026-10-08T16:00:05.000Z" }] }).success).toBe(false);
    expect(cameraDetectionDayIngestSchema.safeParse({ ...day, marks: [mark, mark] }).success).toBe(false);
    expect(cameraDetectionDayIngestSchema.safeParse({ ...day, day_end: day.day_start }).success).toBe(false);
  });

  it("the public mark has no frame file name", () => {
    expect(cameraDetectionMarkSchema.safeParse(mark).success).toBe(false);
    const publicMark: Partial<typeof mark> = { ...mark };
    delete publicMark.frame_filename;
    expect(cameraDetectionMarkSchema.safeParse(publicMark).success).toBe(true);
  });
});
