import { describe, expect, it } from "vitest";
import { cleanOperaTitle, collectionFromRelativePath, compareOperaOrder, sortOperaCatalog, type OperaOrderKey } from "@/domain/opera/catalog-order";

// Every raw name below is a real file name from D:\opera on 2026-09-28.
describe("cleanOperaTitle", () => {
  it("drops the running number and the repeated 剧种 name, and collapses the uploader's spacing", () => {
    expect(cleanOperaTitle("01河北梆子  王玉罄   太白醉写", "河北梆子")).toEqual({ title: "王玉罄 太白醉写", number: 1 });
    expect(cleanOperaTitle("00河北梆子  打金枝全剧", "河北梆子")).toEqual({ title: "打金枝", number: 0 });
  });

  it("unwraps 《》, drops 全剧 and dashes, keeps who is singing", () => {
    expect(cleanOperaTitle("77河北梆子《朱痕记》--主演：魏春蕊", "河北梆子").title).toBe("朱痕记 主演：魏春蕊");
    expect(cleanOperaTitle("72河北梆子《王宝钏》全剧-北京河北梆子剧团演出", "河北梆子").title).toBe("王宝钏 北京河北梆子剧团演出");
    expect(cleanOperaTitle("02河北梆子 《兰陵王》1  斐艳玲主演", "河北梆子").title).toBe("兰陵王 1 斐艳玲主演");
  });

  it("keeps 上/下 and the rest of the name as the uploader wrote it", () => {
    expect(cleanOperaTitle("08河北梆子 白蛇传(上)王云菊、邱瑞德", "河北梆子").title).toBe("白蛇传(上)王云菊、邱瑞德");
    expect(cleanOperaTitle("12河北梆子 陈妙常（上）", "河北梆子").title).toBe("陈妙常（上）");
  });

  it("leaves an already-clean name alone, and does not mistake a year-like film title for a running number", () => {
    expect(cleanOperaTitle("暗礁", "老电影")).toEqual({ title: "暗礁", number: null });
    expect(cleanOperaTitle("1942", "老电影")).toEqual({ title: "1942", number: null });
  });

  it("falls back to the raw name rather than showing nothing", () => {
    expect(cleanOperaTitle("05河北梆子", "河北梆子")).toEqual({ title: "05河北梆子", number: 5 });
  });
});

describe("collectionFromRelativePath", () => {
  it("takes the folder between 剧种 and file, without the playlist's prefix", () => {
    expect(collectionFromRelativePath("河北梆子/中国戏曲：河北梆子大合集（上）/01河北梆子 x.mp4")).toBe("河北梆子大合集");
    expect(collectionFromRelativePath("老电影/老电影集合/暗礁.mp4")).toBe("老电影集合");
  });

  it("is empty for a file directly under its 剧种", () => {
    expect(collectionFromRelativePath("京剧/秦香莲.mp4")).toBe("");
  });
});

describe("compareOperaOrder", () => {
  const key = (category: string, collection: string, number: number | null, title: string): OperaOrderKey => ({ category, collection, number, title });

  it("walks 剧种, then 合集 (上 before 下), then the running number -- not the title", () => {
    const shuffled = [
      key("河北梆子", "河北梆子大合集（下集）", 61, "柜中缘"),
      key("河北梆子", "河北梆子大合集（上）", 13, "陈妙常（下）"),
      key("老电影", "老电影集合", null, "暗礁"),
      key("河北梆子", "河北梆子大合集（上）", 12, "陈妙常（上）"),
      key("河北梆子", "河北梆子大合集（上）", 0, "打金枝"),
    ];
    expect([...shuffled].sort(compareOperaOrder).map((item) => item.title)).toEqual(["打金枝", "陈妙常（上）", "陈妙常（下）", "柜中缘", "暗礁"]);
  });

  it("puts numbered before unnumbered, and orders unnumbered by title", () => {
    const sorted = [key("老电影", "c", null, "白毛女"), key("老电影", "c", null, "暗礁"), key("老电影", "c", 3, "紫痕")].sort(compareOperaOrder);
    expect(sorted.map((item) => item.title)).toEqual(["紫痕", "暗礁", "白毛女"]);
  });
});

describe("collectionFromRelativePath volume markers", () => {
  const under = (folder: string) => collectionFromRelativePath(`河北梆子/${folder}/01x.mp4`);

  it("gives the two real 河北梆子 volume folders one shared collection", () => {
    expect(under("中国戏曲：河北梆子大合集（上）")).toBe("河北梆子大合集");
    expect(under("中国戏曲：河北梆子大合集（下集）")).toBe("河北梆子大合集");
  });

  it("leaves names without a marker alone", () => {
    expect(under("豫剧合集")).toBe("豫剧合集");
    expect(under("中国戏曲：河北梆子大合集")).toBe("河北梆子大合集");
  });

  it("handles half-width parentheses, bare suffixes and 中", () => {
    expect(under("某某合集(上)")).toBe("某某合集");
    expect(under("某某合集下部")).toBe("某某合集");
    expect(under("某某合集（中部）")).toBe("某某合集");
  });

  it("keeps a bare 上/下 that is a title word, and never empties the name", () => {
    expect(under("兵临城下")).toBe("兵临城下");
    expect(under("皇上")).toBe("皇上");
    expect(under("（上）")).toBe("（上）");
    expect(under("下集")).toBe("下集");
  });

  it("orders the merged collection 00..78, 60 before 61", () => {
    const key = (folder: string, number: number): OperaOrderKey => ({ category: "河北梆子", collection: under(folder), number, title: String(number) });
    const first = key("中国戏曲：河北梆子大合集（上）", 60);
    const second = key("中国戏曲：河北梆子大合集（下集）", 61);
    expect(compareOperaOrder(first, second)).toBeLessThan(0);
    expect(compareOperaOrder(second, first)).toBeGreaterThan(0);
    expect(compareOperaOrder(key("中国戏曲：河北梆子大合集（上）", 0), key("中国戏曲：河北梆子大合集（下集）", 78))).toBeLessThan(0);
  });
});

describe("sortOperaCatalog: parts of one play run in part order", () => {
  const entry = (raw: string, number: number) => ({ category: "河北梆子", collection: "河北梆子大合集", number, title: cleanOperaTitle(raw, "河北梆子").title });
  const names = (list: { title: string }[]) => list.map((row) => row.title);
  const keyOf = (row: OperaOrderKey) => row;

  it("puts 前五堂 (numbered 24) before 后五堂 (numbered 23), leaving 22 and 25 where they were", () => {
    const sorted = sortOperaCatalog([
      entry("25河北梆子 另一出", 25),
      entry("23河北梆子 蝴蝶杯 全剧 后五堂", 23),
      entry("22河北梆子 某出", 22),
      entry("24河北梆子 蝴蝶杯 全剧 前五堂", 24),
    ], keyOf);
    expect(names(sorted)).toEqual(["某出", "蝴蝶杯 前五堂", "蝴蝶杯 后五堂", "另一出"]);
  });

  it("is the same as compareOperaOrder when no play is out of order", () => {
    const rows = [entry("03河北梆子 丙", 3), entry("01河北梆子 甲", 1), entry("02河北梆子 乙 上", 2), entry("04河北梆子 乙 下", 4)];
    expect(names(sortOperaCatalog(rows, keyOf))).toEqual(names([...rows].sort(compareOperaOrder)));
  });

  it("leaves a play alone when a part has no number, and never mixes plays or collections", () => {
    const unnumbered = { category: "老电影", collection: "", number: null, title: "北斗 下集" };
    const other = { category: "老电影", collection: "", number: null, title: "北斗 上集" };
    expect(sortOperaCatalog([unnumbered, other], keyOf).map((row) => row.title)).toEqual(["北斗 上集", "北斗 下集"]);
    const elsewhere = { ...entry("30河北梆子 蝴蝶杯 全剧 后五堂", 30), collection: "别的合集" };
    const here = entry("24河北梆子 蝴蝶杯 全剧 前五堂", 24);
    // 别的合集 sorts before 河北梆子大合集 by name; the 蝴蝶杯 halves are not swapped across collections.
    expect(sortOperaCatalog([here, elsewhere], keyOf)).toEqual([elsewhere, here]);
  });

  it("keeps a numeric 上/下 sequence that was already right", () => {
    const rows = [entry("33河北梆子 穆桂英大破天门阵01", 33), entry("34河北梆子 穆桂英大破天门阵02", 34)];
    expect(sortOperaCatalog([rows[1]!, rows[0]!], keyOf)).toEqual(rows);
  });
});
