import type { OperaCatalogItem } from "@/contracts/opera";

/**
 * 为您推荐, under the picture on the 换台 screen. Rules, not a model: one
 * household, a few hundred performances and one viewer's history are far too
 * little for collaborative filtering or embeddings to learn anything a person
 * could not state outright -- and an elderly viewer should be able to see why
 * something is offered ("接着看", "同是京剧"). What is used:
 *
 * - the catalogue's own order (剧种 → 合集 → 上/下), so "related" is
 *   "near it in the same 剧种";
 * - each performance's resume point (Jellyfin, shared across devices);
 * - Jellyfin's favourite flag (收藏), set by the household on the server: a
 *   favourite is offered right after something left half-way and ahead of the
 *   rest -- one of each in the first picks, then the remaining favourites
 *   before the other fillers;
 * - this device's watch history (when each was last watched, whether to the
 *   end), for which 剧种 the viewer keeps coming back to -- each watch counts
 *   half as much every AFFINITY_HALF_LIFE_DAYS.
 *
 * Only the start of a 合集 is offered as something new: nobody wants to be
 * dropped into part five of a six-part 全本.
 */
export type WatchHistory = Readonly<Record<string, { readonly at: number; readonly finished: boolean }>>;

export type RecommendReason = "continue" | "favorite" | "same-kind" | "liked-kind" | "new-kind";

export type Recommendation = { readonly index: number; readonly reason: RecommendReason };

export type RecommendChannel = { readonly item: OperaCatalogItem; readonly category: string };

const DAY_MS = 86_400_000;
export const AFFINITY_HALF_LIFE_DAYS = 14;

export function recommend(
  channels: readonly RecommendChannel[],
  current: number,
  options: { history: WatchHistory; now: number; halfWatched: (item: OperaCatalogItem) => boolean; limit?: number },
): Recommendation[] {
  const { history, now, halfWatched } = options;
  const limit = options.limit ?? 4;
  const here = channels[current];
  if (!here) return [];

  // The current one and 下一出 (one swipe away, already named on screen).
  const taken = new Set<number>([current, current + 1]);
  const picks: Recommendation[] = [];
  const add = (index: number | undefined, reason: RecommendReason) => {
    if (index === undefined || picks.length >= limit || taken.has(index)) return false;
    taken.add(index);
    picks.push({ index, reason });
    return true;
  };

  const isEntry = (index: number) => {
    const channel = channels[index]!;
    const before = channels[index - 1];
    return channel.item.collection === "" || !before || before.category !== channel.category || before.item.collection !== channel.item.collection;
  };
  const fresh = (index: number) => isEntry(index) && history[channels[index]!.item.id] === undefined && !halfWatched(channels[index]!.item);
  // From just after the current one, wrapping round: nearest in the catalogue first.
  const order = channels.map((_, offset) => (current + 1 + offset) % channels.length);
  // Not the 合集 being watched: its next part is 下一出 already.
  const otherWork = (index: number) => here.item.collection === "" || channels[index]!.category !== here.category || channels[index]!.item.collection !== here.item.collection;
  const freshIn = (category: string) => order.filter((index) => channels[index]!.category === category && fresh(index) && otherWork(index));

  const continuing = channels
    .map((_, index) => index)
    .filter((index) => halfWatched(channels[index]!.item))
    .sort((a, b) => (history[channels[b]!.item.id]?.at ?? 0) - (history[channels[a]!.item.id]?.at ?? 0));

  const affinity = new Map<string, number>();
  for (const channel of channels) {
    const watched = history[channel.item.id];
    if (!watched) continue;
    const days = Math.max(0, now - watched.at) / DAY_MS;
    affinity.set(channel.category, (affinity.get(channel.category) ?? 0) + 0.5 ** (days / AFFINITY_HALF_LIFE_DAYS));
  }
  const categories = [...new Set(channels.map((channel) => channel.category))].filter((category) => category !== here.category);
  const liked = categories.filter((category) => (affinity.get(category) ?? 0) > 0).sort((a, b) => affinity.get(b)! - affinity.get(a)!);
  // A 剧种 never watched here, a different one for each performance on screen.
  const unwatched = categories.filter((category) => !affinity.has(category));
  const newKind = unwatched.length > 0 ? unwatched[current % unwatched.length]! : null;

  // Not `fresh`: a favourite is wanted again however often it was watched.
  const favorites = order.filter((index) => channels[index]!.item.favorite);
  const sameKind = freshIn(here.category);
  const likedKind = liked.flatMap((category) => freshIn(category).slice(0, 2));
  const newKindPool = newKind ? freshIn(newKind) : [];

  add(continuing.find((index) => !taken.has(index)), "continue");
  add(favorites.find((index) => !taken.has(index)), "favorite");
  add(sameKind.find((index) => !taken.has(index)), "same-kind");
  add(likedKind.find((index) => !taken.has(index)), "liked-kind");
  add(newKindPool.find((index) => !taken.has(index)), "new-kind");
  for (const index of favorites) add(index, "favorite");
  for (const index of sameKind) add(index, "same-kind");
  for (const index of likedKind) add(index, "liked-kind");
  for (const index of newKindPool) add(index, "new-kind");
  for (const index of order) if (fresh(index) && otherWork(index)) add(index, "new-kind");
  return picks;
}
