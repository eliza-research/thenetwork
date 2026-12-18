import { expect, test } from "vitest";
import type { ObsFeedItem } from "../src/types.ts";
import { latestFeedItems } from "../web/feed-order.ts";

const item = (seq: number, t: number, text: string): ObsFeedItem => ({ seq, t, kind: "engine", text });

test("a backfilled older feed item is not shown as the newest", () => {
  const feed = [item(1, 1000, "old"), item(2, 3000, "newest"), item(3, 2000, "backfilled-older")];
  expect(latestFeedItems(feed).map(x => x.text)).toEqual(["newest", "backfilled-older", "old"]);
  // The input order is left alone.
  expect(feed.map(x => x.seq)).toEqual([1, 2, 3]);
});

test("the feed page keeps the latest items by event time, not arrival", () => {
  const feed = Array.from({ length: 150 }, (_, i) => item(i + 1, 2000 + i, `t${2000 + i}`));
  feed.push(item(151, 1, "ancient-backfill"));
  const page = latestFeedItems(feed);
  expect(page).toHaveLength(150);
  expect(page.some(x => x.text === "ancient-backfill")).toBe(false);
  expect(page.at(-1)!.text).toBe("t2000");
  expect(page[0]!.text).toBe("t2149");
});

test("feed items at the same time keep arrival order, newest arrival first", () => {
  const feed = [item(1, 1000, "first"), item(2, 1000, "second")];
  expect(latestFeedItems(feed).map(x => x.text)).toEqual(["second", "first"]);
});
