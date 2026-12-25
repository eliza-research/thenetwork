import type { ObsFeedItem } from "../src/types.ts";

/**
 * The latest feed items, newest first. Producers append by arrival (Store.pushFeed
 * assigns `seq` when an item arrives, and RealSource.loadFeed can surface a
 * previously unseen event older than the current tail), so array position is not
 * recency: order by event time, breaking ties by arrival sequence, before taking
 * the page. Otherwise a backfilled older item is shown as the newest and can push
 * a genuinely newer item out of the page.
 */
export function latestFeedItems(items: readonly ObsFeedItem[], limit = 150): ObsFeedItem[] {
  return [...items].sort((a, b) => a.t - b.t || a.seq - b.seq).slice(-limit).reverse();
}
