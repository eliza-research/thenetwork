import { describe, expect, test } from "vitest";
import { dedupeKey, MemoryNotifyStore } from "../src/store.ts";

const base = { personId: "per_1", app: "friendship", urgency: "normal" as const, summary: "An update." };

describe("notify dedupeKey separator", () => {
  test("a pipe inside one field does not forge another tuple's key", () => {
    const a = { ...base, eventType: "plan", subjectId: "opp_1|extra" };
    const b = { ...base, eventType: "plan|opp_1", subjectId: "extra" };
    const c = { ...base, eventType: "plan", subjectId: "opp_1%7Cextra" };
    expect(new Set([dedupeKey(a), dedupeKey(b), dedupeKey(c)]).size).toBe(3);
  });

  test("ordinary ids keep the stored key spelling", () => {
    expect(dedupeKey({ ...base, eventType: "plan", subjectId: "opp_1" }))
      .toBe("per_1|friendship|plan|opp_1");
  });

  test("both forged tuples are stored as separate inbox items", async () => {
    const store = new MemoryNotifyStore();
    const now = Date.UTC(2026, 11, 18, 12, 0, 0);
    const a = await store.addItem({ ...base, eventType: "plan", subjectId: "opp_1|extra" }, now);
    const b = await store.addItem({ ...base, eventType: "plan|opp_1", subjectId: "extra" }, now + 1);
    expect(a.created).toBe(true);
    expect(b.created).toBe(true);
    expect(b.item.id).not.toBe(a.item.id);
    const again = await store.addItem({ ...base, eventType: "plan", subjectId: "opp_1|extra" }, now + 2);
    expect(again.created).toBe(false);
    expect(again.item.id).toBe(a.item.id);
  });
});
