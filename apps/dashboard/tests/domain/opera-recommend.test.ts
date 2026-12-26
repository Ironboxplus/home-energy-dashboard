import { describe, expect, it } from "vitest";
import type { OperaCatalogItem } from "@/contracts/opera";
import { AFFINITY_HALF_LIFE_DAYS, recommend, type RecommendChannel, type WatchHistory } from "@/domain/opera/recommend";

const item = (id: string, collection = "", positionSeconds = 0, favorite = false): OperaCatalogItem => ({
  id,
  title: id,
  collection,
  overview: "",
  durationSeconds: 3600,
  positionSeconds,
  playedPercentage: (positionSeconds / 3600) * 100,
  favorite,
  trickplay: null,
});

// 换台 order: 剧种 → 合集 → parts.
const channels: RecommendChannel[] = [
  { category: "京剧", item: item("锁麟囊-上", "锁麟囊") },
  { category: "京剧", item: item("锁麟囊-下", "锁麟囊") },
  { category: "京剧", item: item("贵妃醉酒") },
  { category: "京剧", item: item("空城计") },
  { category: "越剧", item: item("红楼梦-1", "红楼梦") },
  { category: "越剧", item: item("红楼梦-2", "红楼梦") },
  { category: "越剧", item: item("梁祝", "", 900) },
  { category: "黄梅戏", item: item("天仙配") },
  { category: "黄梅戏", item: item("女驸马") },
  { category: "豫剧", item: item("花木兰") },
];
const at = (id: string) => channels.findIndex((channel) => channel.item.id === id);
const titles = (picks: { index: number }[]) => picks.map((pick) => channels[pick.index]!.item.id);
const halfWatched = (candidate: OperaCatalogItem) => candidate.positionSeconds >= 10;
const NOW = Date.UTC(2026, 9, 7);
const DAY = 86_400_000;

describe("recommend", () => {
  it("offers what was left half-way first, then the same 剧种, a liked one and a new one", () => {
    const history: WatchHistory = { "天仙配": { at: NOW - DAY, finished: true } };
    const picks = recommend(channels, at("锁麟囊-上"), { history, now: NOW, halfWatched });
    expect(picks.map((pick) => pick.reason)).toEqual(["continue", "same-kind", "liked-kind", "new-kind"]);
    expect(titles(picks).slice(0, 3)).toEqual(["梁祝", "贵妃醉酒", "女驸马"]);
  });

  it("never offers the one on screen, 下一出, or another part of the 合集 being watched", () => {
    const picks = recommend(channels, at("锁麟囊-上"), { history: {}, now: NOW, halfWatched, limit: 10 });
    expect(titles(picks)).not.toContain("锁麟囊-上");
    expect(titles(picks)).not.toContain("锁麟囊-下");
  });

  it("starts a 合集 at its beginning, never in the middle", () => {
    const picks = recommend(channels, at("贵妃醉酒"), { history: {}, now: NOW, halfWatched, limit: 10 });
    expect(titles(picks)).toContain("红楼梦-1");
    expect(titles(picks)).not.toContain("红楼梦-2");
  });

  it("does not offer again what was already watched here", () => {
    const history: WatchHistory = { "贵妃醉酒": { at: NOW - DAY, finished: true } };
    const picks = recommend(channels, at("锁麟囊-上"), { history, now: NOW, halfWatched, limit: 10 });
    expect(titles(picks)).not.toContain("贵妃醉酒");
    expect(titles(picks)).toContain("空城计");
  });

  it("prefers the 剧种 watched more, and recently, over one watched long ago", () => {
    const history: WatchHistory = {
      "花木兰": { at: NOW - 10 * AFFINITY_HALF_LIFE_DAYS * DAY, finished: true },
      "女驸马": { at: NOW - DAY, finished: false },
    };
    const picks = recommend(channels, at("空城计"), { history, now: NOW, halfWatched });
    expect(picks.find((pick) => pick.reason === "liked-kind")?.index).toBe(at("天仙配"));
  });

  it("is the same for the same performance, and nothing for an unknown one", () => {
    const options = { history: {}, now: NOW, halfWatched };
    expect(recommend(channels, 2, options)).toEqual(recommend(channels, 2, options));
    expect(recommend(channels, -1, options)).toEqual([]);
    expect(recommend([], 0, options)).toEqual([]);
  });
});

describe("recommend: 收藏 (Jellyfin favourites)", () => {
  const withFavorites: RecommendChannel[] = [
    { category: "京剧", item: item("锁麟囊") },
    { category: "京剧", item: item("贵妃醉酒") },
    { category: "京剧", item: item("空城计") },
    { category: "越剧", item: item("梁祝", "", 900) },
    { category: "越剧", item: item("红楼梦", "", 0, true) },
    { category: "豫剧", item: item("花木兰", "", 0, true) },
    { category: "豫剧", item: item("朝阳沟", "", 0, true) },
  ];
  const idx = (id: string) => withFavorites.findIndex((channel) => channel.item.id === id);
  const names = (picks: { index: number }[]) => picks.map((pick) => withFavorites[pick.index]!.item.id);

  it("offers a favourite right after what was left half-way and ahead of the same 剧种", () => {
    const picks = recommend(withFavorites, idx("锁麟囊"), { history: {}, now: NOW, halfWatched });
    expect(picks.map((pick) => pick.reason).slice(0, 3)).toEqual(["continue", "favorite", "same-kind"]);
    expect(names(picks).slice(0, 2)).toEqual(["梁祝", "红楼梦"]);
  });

  it("offers a favourite even when it was watched before, and never the one on screen or 下一出", () => {
    const history: WatchHistory = { "红楼梦": { at: NOW - DAY, finished: true } };
    const picks = recommend(withFavorites, idx("花木兰"), { history, now: NOW, halfWatched, limit: 10 });
    expect(names(picks)).not.toContain("花木兰");
    expect(names(picks)).not.toContain("朝阳沟");
    expect(picks.find((pick) => pick.index === idx("红楼梦"))?.reason).toBe("favorite");
  });

  it("puts the remaining favourites before the other fillers", () => {
    const picks = recommend(withFavorites, idx("锁麟囊"), { history: {}, now: NOW, halfWatched, limit: 10 });
    const reasons = picks.map((pick) => pick.reason);
    expect(reasons.lastIndexOf("favorite")).toBeLessThan(reasons.indexOf("new-kind") === -1 ? Infinity : reasons.indexOf("new-kind"));
    expect(names(picks).filter((name) => ["红楼梦", "花木兰", "朝阳沟"].includes(name)).length).toBe(3);
  });

  it("is unchanged when nothing is a favourite", () => {
    const picks = recommend(channels, at("锁麟囊-上"), { history: {}, now: NOW, halfWatched });
    expect(picks.some((pick) => pick.reason === "favorite")).toBe(false);
  });
});
