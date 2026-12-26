/**
 * The parts of one play -- 上/中/下, or 1/2/3 -- must play back-to-back
 * (user: 「一个戏的上下2出是一定要连续播放」): an 8-second countdown with a
 * 不换了 button between 白蛇传(上) and 白蛇传(下) interrupts the story.
 *
 * Works on the cleaned title (catalog-order.ts's cleanOperaTitle: running
 * number and 剧种 prefix gone, 《》 turned into spaces). A part marker is:
 * - 上/中/下 or a 1-2 digit number inside full- or half-width parentheses
 *   anywhere after the base ("白蛇传(上)王云菊、邱瑞德" -- the performers after
 *   the parentheses stay part of the base, so both halves share it);
 * - or the final token after whitespace: "八月十五月儿圆 上", "北斗 下集",
 *   "哪咤闹海 1";
 * - or a final 前/后 half, after whitespace, optionally with a count word
 *   ("蝴蝶杯 前五堂", "后五堂", "前半场", "后本"): 前 = part 1, 后 = part 2;
 * - or 1-2 digits attached to the very end of a base ending in a non-digit:
 *   "赵氏孤儿1", "穆桂英大破天门阵01".
 * A 下 that is a word of the title ("兵临城下"), a year ("…（电影1982）") and a
 * name that merely ends in a number's digits ("1942") are not parts.
 */
export type PlayPart = { readonly base: string; readonly part: number };

const ORDINAL: Record<string, number> = { 上: 1, 中: 2, 下: 3 };
const PAREN_MARKER = /[（(]\s*(上|中|下|\d{1,2})\s*[集部本]?\s*[）)]/g;
const TRAILING_TOKEN = /^(.*\S)\s+(上|中|下|\d{1,2})[集部本]?$/;
// The count word is optional, but the whitespace before 前/后 is not: a title that
// merely ends in 前/后 ("人面桃花前传" aside, "…以前", "…之后") is not a half.
const HALF_TOKEN = /^(.*\S)\s+(前|后)(?:[一二三四五六七八九十\d]+堂|半场|半|本|部)?$/;
const ATTACHED_DIGITS = /^(.*[^\d\s])(\d{1,2})$/;

function partNumber(marker: string): number {
  return ORDINAL[marker] ?? Number(marker);
}

function tidy(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function playPart(title: string): PlayPart | null {
  const text = tidy(title);
  const parens = [...text.matchAll(PAREN_MARKER)];
  const last = parens[parens.length - 1];
  if (last && last.index !== undefined) {
    const before = tidy(text.slice(0, last.index));
    const base = tidy(`${before} ${text.slice(last.index + last[0].length)}`);
    if (before) return { base, part: partNumber(last[1]!) };
  }
  const token = TRAILING_TOKEN.exec(text);
  if (token) return { base: tidy(token[1]!), part: partNumber(token[2]!) };
  const half = HALF_TOKEN.exec(text);
  if (half) return { base: tidy(half[1]!), part: half[2] === "前" ? 1 : 2 };
  const attached = ATTACHED_DIGITS.exec(text);
  if (attached) return { base: tidy(attached[1]!), part: partNumber(attached[2]!) };
  return null;
}

export type PartSubject = { readonly category: string; readonly collection: string; readonly title: string };

/**
 * Whether `b` goes on from `a`: same 剧种 and 合集, the same base, a higher
 * part. The caller only ever passes the immediately following channel, so
 * 上→下 with no 中 counts as well as 上→中.
 */
export function isNextPart(a: PartSubject, b: PartSubject): boolean {
  if (a.category !== b.category || a.collection !== b.collection) return false;
  const first = playPart(a.title);
  const second = playPart(b.title);
  return first !== null && second !== null && first.base === second.base && second.part > first.part;
}
