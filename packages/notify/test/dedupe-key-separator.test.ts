import { describe, expect, test } from "vitest";
import { MemoryNotifyStore, dedupeKey } from "../src/store.ts";

describe("notify dedupeKey separator escaping", () => {
  test("a separator inside one part cannot collide with the next part", () => {
    const a = { personId: "a|b", app: "c", eventType: "plan", subjectId: "x" };
    const b = { personId: "a", app: "b|c", eventType: "plan", subjectId: "x" };
    expect(dedupeKey(a)).not.toBe(dedupeKey(b));
    // The escape character itself is escaped, so a literal "%7C" is not a separator either.
    expect(dedupeKey({ ...a, personId: "a%7Cb", app: "c" })).not.toBe(dedupeKey(a));
  });

  test("ordinary ids keep the existing key format", () => {
    expect(dedupeKey({ personId: "c1", app: "friends", eventType: "plan", subjectId: "x" })).toBe("c1|friends|plan|x");
  });

  test("colliding spellings insert as separate items, true duplicates still dedupe", async () => {
    const s = new MemoryNotifyStore();
    const base = { eventType: "plan", urgency: "normal" as const, summary: "An update." };
    const a = await s.addItem({ ...base, personId: "a|b", app: "c", subjectId: "x" }, 1_000);
    const b = await s.addItem({ ...base, personId: "a", app: "b|c", subjectId: "x" }, 1_001);
    expect(a.created).toBe(true);
    expect(b.created).toBe(true);
    expect(b.item.id).not.toBe(a.item.id);
    const again = await s.addItem({ ...base, personId: "a|b", app: "c", subjectId: "x", summary: "other" }, 1_002);
    expect(again.created).toBe(false);
    expect(again.item.id).toBe(a.item.id);
  });
});
