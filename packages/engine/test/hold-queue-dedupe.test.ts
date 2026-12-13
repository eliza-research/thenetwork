import { describe, expect, test } from "vitest";
import { addToHold, revalidateHold } from "../src/attention.ts";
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
