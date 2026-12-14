import { describe, expect, test } from "vitest";
import { addToHold, composeMessage, revalidateHold } from "../src/attention.ts";
import type { AttentionItem, HeldItem } from "../src/types.ts";
const NOW = Date.UTC(2026, 11, 13, 12, 0);
const DAY = 86_400_000;
const item = (id: string, key: string, enjoy: number): AttentionItem => ({
  id, memberId: "m1" as AttentionItem["memberId"], kind: "event_suggestion", category: "social",
  others: [], involvesMember: false, effort: "glance", enjoy, accept: 1,
  urgency: { expiresAt: NOW + 7 * DAY }, createdAt: NOW, reviewState: "not_needed", key,
});
const held = (id: string, key: string, enjoy: number): HeldItem => ({
  ...item(id, key, enjoy), heldReason: "digest_wait", heldAt: NOW - DAY, revalidateAt: NOW,
});
describe("hold queue deduplication", () => {
  test("re-proposing a key held twice leaves one entry", () => {
    const res = addToHold([held("i1", "k1", 0.1), held("i2", "k1", 0.1)], item("i3", "k1", 0.99), { categoryWeight: {} }, NOW);
    expect(res.added).toBe(true);
    expect(res.queue.map(x => x.id)).toEqual(["i3"]);
  });
  test("revalidation keeps one copy of a duplicated item", () => {
    const res = revalidateHold([held("i1", "k1", 0.5), held("i1", "k1", 0.5), held("i2", "k2", 0.5)], NOW);
    expect(res.kept.map(x => x.id)).toEqual(["i1", "i2"]);
    expect(res.dropped.map(x => x.reason)).toEqual(["duplicate"]);
  });
});

test("expired, rejected and ineligible rows do not reserve a live id or key", () => {
  const live = held("live", "offer", 0.8);
  const expired = { ...live, urgency: { expiresAt: NOW } };
  const rejected = { ...live, reviewState: "rejected" as const };
  const blocked = { ...live, id: "blocked", others: ["other"] };
  const stale = { ...live, id: "stale" };
  const result = revalidateHold([expired, rejected, blocked, stale, live], NOW,
    id => id === "other" ? "blocked" : null, row => row === stale ? "withdrawn" : null);
  expect(result.kept.map(row => row.id)).toEqual(["live"]);
  expect(result.dropped.map(row => row.reason)).toEqual(["expired", "review_rejected", "partner_ineligible:blocked", "withdrawn"]);
});

test("only a kept item can claim its id or key, independent of input order", () => {
  const strongest = held("a", "shared", 0.95);
  const crossed = held("b", "shared", 0.5);
  const other = held("b", "other", 0.4);
  for (const rows of [[crossed, strongest, other], [other, strongest, crossed]]) {
    const result = revalidateHold(rows, NOW);
    expect(result.kept.map(row => row.key).sort()).toEqual(["other", "shared"]);
    expect(result.dropped).toEqual([{ item: crossed, reason: "duplicate" }]);
  }
});

test("weak replacements leave the strongest live hold and its original validation time", () => {
  const stale = { ...held("old", "offer", 1), urgency: { expiresAt: NOW } };
  const best = held("best", "offer", 0.95);
  const low = held("low", "offer", 0.1);
  const result = addToHold([stale, low, best], item("new", "offer", 0.6), { categoryWeight: {} }, NOW);
  expect(result).toMatchObject({ added: false, reason: "duplicate", queue: [best] });
  expect(result.evicted.map(row => row.id).sort()).toEqual(["low", "old"]);
  expect(addToHold([stale], item("new", "offer", 0.6), { categoryWeight: {} }, NOW).added).toBe(true);
});

test("a duplicate id with another key cannot create a second slot", () => {
  const old = held("same", "first", 0.8);
  const next = addToHold([old], item("same", "second", 0.4), { categoryWeight: {} }, NOW);
  expect(next.queue).toEqual([old]);
  expect(next.reason).toBe("duplicate");
});

test("a partner probe takes priority over a cold copy", () => {
  const first = { ...held("first", "offer", 1), stage: "first" as const };
  const partner = { ...held("partner", "offer", 0.2), stage: "partner" as const };
  expect(revalidateHold([first, partner], NOW).kept.map(row => row.id)).toEqual(["partner"]);
  expect(addToHold([first], partner, { categoryWeight: {} }, NOW).queue.map(row => row.id)).toEqual(["partner"]);
  expect(addToHold([partner], first, { categoryWeight: {} }, NOW).queue).toEqual([partner]);
});

test("a rejected replacement cannot evict the eligible hold", () => {
  const old = held("active", "offer", 0.3);
  const rejected = { ...item("rejected", "offer", 1), reviewState: "rejected" as const };
  expect(addToHold([old], rejected, { categoryWeight: {} }, NOW)).toMatchObject({
    queue: [old], reason: "review_rejected", added: false,
  });
});

test("digest composes the strongest eligible item after stale and duplicate copies", () => {
  const live = item("same", "event", 0.98);
  const result = composeMessage({
    member: {
      memberId: live.memberId, state: "normal", age: 30, tz: "UTC", quietHours: [22, 7], onlyWhenAsked: false,
      prefs: { mode: "digest", digestDays: [1, 3], digestHour: 12, digestPeriod: "week", categoryWeight: {}, maxItemsPerDigest: 3, romanceInDigest: false },
    },
    items: [{ ...live, urgency: { expiresAt: NOW } }, { ...live, enjoy: 0.6 }, live],
    ledger: [], conversation: { outboundSinceInbound: 0 }, now: NOW, mode: "digest",
  });
  expect(result.items).toEqual([live]);
  expect(result.skipped).toContainEqual({ itemId: live.id, reason: "expired" });
  expect(result.skipped).toContainEqual({ itemId: live.id, reason: "duplicate_item" });
});
