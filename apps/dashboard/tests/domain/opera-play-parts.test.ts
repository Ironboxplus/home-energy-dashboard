import { describe, expect, it } from "vitest";
import { cleanOperaTitle } from "@/domain/opera/catalog-order";
import { isNextPart, playPart } from "@/domain/opera/play-parts";

const CATEGORY = "河北梆子";
const clean = (raw: string) => cleanOperaTitle(raw, CATEGORY).title;
const subject = (raw: string) => ({ category: CATEGORY, collection: "河北梆子大合集", title: clean(raw) });

// Real raw names from the library, run through cleanOperaTitle as the catalog does.
const PLAYS: Array<Array<[string, string, number]>> = [
  [["04河北梆子 八月十五月儿圆 上", "八月十五月儿圆", 1], ["05河北梆子 八月十五月儿圆 下", "八月十五月儿圆", 3]],
  [["08河北梆子 白蛇传(上)王云菊、邱瑞德", "白蛇传 王云菊、邱瑞德", 1], ["09河北梆子 白蛇传(下)王云菊、邱瑞德", "白蛇传 王云菊、邱瑞德", 3]],
  [["12河北梆子 陈妙常（上）", "陈妙常", 1], ["13河北梆子 陈妙常（下）", "陈妙常", 3]],
  [["30河北梆子 牧羊圈(上)王景雪、刘凤岭", "牧羊圈 王景雪、刘凤岭", 1], ["31河北梆子 牧羊圈(中)王景雪、刘凤岭", "牧羊圈 王景雪、刘凤岭", 2], ["32河北梆子 牧羊圈(下)王景雪、刘凤岭", "牧羊圈 王景雪、刘凤岭", 3]],
  [["33河北梆子 穆桂英大破天门阵01", "穆桂英大破天门阵", 1], ["34河北梆子 穆桂英大破天门阵02", "穆桂英大破天门阵", 2]],
  [["45河北梆子 王玉磬 赵氏孤儿1", "王玉磬 赵氏孤儿", 1], ["46河北梆子 王玉磬 赵氏孤儿2", "王玉磬 赵氏孤儿", 2], ["47河北梆子 王玉磬 赵氏孤儿3", "王玉磬 赵氏孤儿", 3]],
  [["58河北梆子《丁香割肉》上", "丁香割肉", 1], ["59河北梆子《丁香割肉》下", "丁香割肉", 3]],
  [["64河北梆子《哪咤闹海》1", "哪咤闹海", 1], ["65河北梆子《哪咤闹海》2", "哪咤闹海", 2]],
  [["67河北梆子《三娘教子》(上)", "三娘教子", 1], ["68河北梆子《三娘教子》(下)", "三娘教子", 3]],
];

describe("playPart", () => {
  it("reads every real multi-part title into a shared base and a part number", () => {
    for (const play of PLAYS) {
      for (const [raw, base, part] of play) expect(playPart(clean(raw))).toEqual({ base, part });
    }
  });

  it("reads the 老电影 names, which carry no running number", () => {
    expect(playPart("北斗 上集")).toEqual({ base: "北斗", part: 1 });
    expect(playPart(cleanOperaTitle("北斗  下集", "老电影").title)).toEqual({ base: "北斗", part: 3 });
  });

  it("does not take a title word, a year or a plain cast list for a part", () => {
    expect(playPart(clean("兵临城下"))).toBeNull();
    expect(playPart(cleanOperaTitle("001豫剧《洛阳桥》曾广兰 韩培玲 王雪景（电影1982）", "豫剧").title)).toBeNull();
    expect(playPart(cleanOperaTitle("104豫剧《英娘》党玉倩 袁新平 王建中", "豫剧").title)).toBeNull();
    expect(playPart("1942")).toBeNull();
  });
});

describe("isNextPart", () => {
  it("is true for each consecutive pair of every real play, including 上 -> 下 with no 中", () => {
    for (const play of PLAYS) {
      for (let i = 0; i + 1 < play.length; i += 1) expect(isNextPart(subject(play[i]![0]), subject(play[i + 1]![0]))).toBe(true);
    }
  });

  it("is false across different plays, backwards, or across collections and 剧种", () => {
    expect(isNextPart(subject("05河北梆子 八月十五月儿圆 下"), subject("08河北梆子 白蛇传(上)王云菊、邱瑞德"))).toBe(false);
    expect(isNextPart(subject("13河北梆子 陈妙常（下）"), subject("12河北梆子 陈妙常（上）"))).toBe(false);
    expect(isNextPart(subject("12河北梆子 陈妙常（上）"), { ...subject("13河北梆子 陈妙常（下）"), collection: "别的合集" })).toBe(false);
    expect(isNextPart(subject("12河北梆子 陈妙常（上）"), { ...subject("13河北梆子 陈妙常（下）"), category: "豫剧" })).toBe(false);
  });

  it("is false when either side is not a part at all", () => {
    expect(isNextPart(subject("兵临城下"), subject("12河北梆子 陈妙常（上）"))).toBe(false);
    expect(isNextPart(subject("12河北梆子 陈妙常（上）"), subject("兵临城下"))).toBe(false);
  });
});

describe("playPart: 前/后 halves", () => {
  it("reads the real 蝴蝶杯 titles, 前 as part 1 and 后 as part 2, with one shared base", () => {
    expect(playPart(clean("24河北梆子 蝴蝶杯 全剧 前五堂"))).toEqual({ base: "蝴蝶杯", part: 1 });
    expect(playPart(clean("23河北梆子 蝴蝶杯 全剧 后五堂"))).toEqual({ base: "蝴蝶杯", part: 2 });
  });

  it("accepts other count words, and a bare 前/后 after whitespace", () => {
    expect(playPart("某戏 前半场")).toEqual({ base: "某戏", part: 1 });
    expect(playPart("某戏 后本")).toEqual({ base: "某戏", part: 2 });
    expect(playPart("某戏 前")).toEqual({ base: "某戏", part: 1 });
    expect(playPart("某戏 后半")).toEqual({ base: "某戏", part: 2 });
  });

  it("does not take a title that merely ends in 前/后 for a half", () => {
    expect(playPart("人面桃花前")).toBeNull();
    expect(playPart("大唐盛世之后")).toBeNull();
    expect(playPart("人面桃花前传")).toBeNull();
    expect(playPart("某戏 前传")).toBeNull();
  });

  it("makes 前五堂 the next part after nothing, and 后五堂 the one that follows 前五堂", () => {
    const first = subject("24河北梆子 蝴蝶杯 全剧 前五堂");
    const second = subject("23河北梆子 蝴蝶杯 全剧 后五堂");
    expect(isNextPart(first, second)).toBe(true);
    expect(isNextPart(second, first)).toBe(false);
  });
});
