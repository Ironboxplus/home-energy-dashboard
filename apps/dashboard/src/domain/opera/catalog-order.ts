/**
 * How a performance is named and where it sits in the 换台 order.
 *
 * The library is whatever yt-dlp wrote under `D:\opera\<剧种>\<合集>\`, and
 * the file names are the uploader's: "01河北梆子  王玉罄   太白醉写",
 * "77河北梆子《朱痕记》--主演：魏春蕊", "老电影集合 p01 暗礁" already reduced
 * to "暗礁". A household member reads the title in large type and nothing
 * else, so the running number and the repeated 剧种 name come off, the 《》
 * and "全剧" go, and the number is kept only to put 上 before 下.
 */

export type OperaTitle = {
  /** What is shown. Never empty: falls back to the raw name. */
  readonly title: string;
  /** The uploader's running number, when the name starts with one. */
  readonly number: number | null;
};

// 1-3 digits only, so a film called "1942" keeps its name.
const LEADING_NUMBER = /^(\d{1,3})(?!\d)\s*/;

export function cleanOperaTitle(raw: string, category: string): OperaTitle {
  const trimmed = raw.trim();
  const match = LEADING_NUMBER.exec(trimmed);
  const number = match ? Number(match[1]) : null;
  let rest = match ? trimmed.slice(match[0].length) : trimmed;
  if (category && rest.startsWith(category)) rest = rest.slice(category.length);
  rest = rest
    .replace(/《([^》]*)》/g, " $1 ")
    .replace(/全剧/g, " ")
    .replace(/-+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { title: rest || trimmed, number };
}

/**
 * The 合集 folder between the 剧种 and the file, or "" for a file placed
 * directly under its 剧种. B 站 playlist titles carry a "中国戏曲：" style
 * prefix; only what follows the last full- or half-width colon is kept.
 */
export function collectionFromRelativePath(relativePath: string): string {
  const segments = relativePath.split("/");
  if (segments.length < 3) return "";
  const folder = segments[segments.length - 2] ?? "";
  const afterColon = folder.split(/[：:]/).pop()?.trim() ?? "";
  return stripVolumeMarker(afterColon || folder);
}

// "（上）", "(下集)", "（中部）": parentheses around 上/中/下, optionally + 集/部/册/卷.
const PARENTHESISED_VOLUME = /[（(]\s*[上中下][集部册卷]?\s*[）)]\s*$/;
// The same words bare, only with their suffix ("…上集", "…下部"): a bare trailing
// 上/下 is a word of a real title and stays.
const BARE_VOLUME = /[上中下][集部册卷]\s*$/;

/**
 * 河北梆子 came as two folders, "…大合集（上）" and "…大合集（下集）", which
 * made two shelves and looked like the second half was missing (user:
 * 「河北梆子你可以全弄成一个大合集」). One trailing volume marker comes off so the
 * volumes share a name; the uploader's running numbers (00-60, 61-78) then
 * order the merged collection. Never strips down to nothing.
 */
function stripVolumeMarker(name: string): string {
  for (const marker of [PARENTHESISED_VOLUME, BARE_VOLUME]) {
    const stripped = name.replace(marker, "").trim();
    if (stripped !== name && stripped) return stripped;
  }
  return name;
}

import { playPart } from "@/domain/opera/play-parts";

const collator = new Intl.Collator("zh-Hans-CN", { numeric: true });

export type OperaOrderKey = {
  readonly category: string;
  readonly collection: string;
  readonly number: number | null;
  readonly title: string;
};

/** 剧种, then 合集, then the uploader's number (numbered before unnumbered), then title -- the order 换台 walks. */
export function compareOperaOrder(a: OperaOrderKey, b: OperaOrderKey): number {
  return (
    collator.compare(a.category, b.category)
    || collator.compare(a.collection, b.collection)
    || (a.number ?? Number.POSITIVE_INFINITY) - (b.number ?? Number.POSITIVE_INFINITY)
    || collator.compare(a.title, b.title)
  );
}

/**
 * The 换台 order of a whole catalogue: compareOperaOrder, except that the parts
 * of one play run in part order whatever the uploader numbered them. 蝴蝶杯 came
 * as "23 … 后五堂" and "24 … 前五堂" -- the second half numbered before the
 * first -- so by number alone the story played backwards.
 *
 * Done by handing the play's own running numbers back out in part order (the
 * parts keep the same set of slots, so everything around them stays put and the
 * comparator stays a plain total order, which a pairwise "parts override the
 * number" rule would not). A play with a part lacking a number is left as is.
 */
export function sortOperaCatalog<T>(items: readonly T[], keyOf: (item: T) => OperaOrderKey): T[] {
  const groups = new Map<string, { item: T; part: number }[]>();
  for (const item of items) {
    const itemKey = keyOf(item);
    const part = playPart(itemKey.title);
    if (!part) continue;
    const key = `${itemKey.category}\u0000${itemKey.collection}\u0000${part.base}`;
    const members = groups.get(key) ?? [];
    members.push({ item, part: part.part });
    groups.set(key, members);
  }
  const effectiveNumber = new Map<T, number | null>();
  for (const members of groups.values()) {
    if (members.length < 2 || members.some((member) => keyOf(member.item).number === null)) continue;
    const slots = members.map((member) => keyOf(member.item).number!).sort((a, b) => a - b);
    const inPartOrder = [...members].sort((a, b) => a.part - b.part || keyOf(a.item).number! - keyOf(b.item).number!);
    inPartOrder.forEach((member, index) => effectiveNumber.set(member.item, slots[index]!));
  }
  const keyed = (item: T): OperaOrderKey => ({ ...keyOf(item), number: effectiveNumber.has(item) ? effectiveNumber.get(item)! : keyOf(item).number });
  return [...items].sort((a, b) => compareOperaOrder(keyed(a), keyed(b)));
}
