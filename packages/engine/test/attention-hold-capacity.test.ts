import { describe, expect, test } from "vitest";
import { addToHold, revalidateHold } from "../src/attention.ts";
import type { AttentionItem, HeldItem } from "../src/types.ts";

const NOW = Date.UTC(2026, 0, 5, 12, 0);
const DAY = 86_400_000;
const item = (id: string, enjoy: number, expiresAt = NOW + 7 * DAY): AttentionItem => ({
  id, memberId: "m1" as AttentionItem["memberId"], kind: "event_suggestion", category: "social",
  others: [], involvesMember: false, effort: "glance", enjoy, accept: 1,
  urgency: { expiresAt }, createdAt: NOW, reviewState: "not_needed", key: `k-${id}`,
});
const held = (id: string, enjoy: number): HeldItem => ({
  ...item(id, enjoy), heldReason: "digest_wait", heldAt: NOW - DAY, revalidateAt: NOW,
});

describe("addToHold capacity and expiry bounds", () => {
  test("a queue already over capacity is evicted down to capacity", () => {
    const queue = Array.from({ length: 15 }, (_, i) => held(`old-${i}`, 0.1 + i / 100));
    const res = addToHold(queue, item("new", 0.99), { categoryWeight: {} }, NOW);
    expect(res.added).toBe(true);
    expect(res.queue).toHaveLength(10);
    expect(res.queue.some(x => x.id === "new")).toBe(true);
    expect(res.evicted).toHaveLength(6);
  });

  test("a non-finite expiry is expired, in add and in revalidation", () => {
    const res = addToHold([], item("nan", 0.9, NaN), { categoryWeight: {} }, NOW);
    expect(res.added).toBe(false);
    expect(res.reason).toBe("expired");
    const stale: HeldItem = { ...held("stale", 0.9), urgency: { expiresAt: Infinity } };
    const check = revalidateHold([stale], NOW);
    expect(check.kept).toHaveLength(0);
    expect(check.dropped[0]?.reason).toBe("expired");
  });
});
