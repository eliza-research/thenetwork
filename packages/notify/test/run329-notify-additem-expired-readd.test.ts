import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-additem-expired-readd", () => {
  test("notify-additem-expired-readd", async () => {
    const store = new MemoryNotifyStore(); const input = { personId: "p1", app: "ntwrk", eventType: "plan", subjectId: "s1", urgency: "normal" as const, summary: "plan today", expiresAt: 100 };
    const first = await store.addItem(input, 0); expect(first.created).toBe(true); expect((await store.addItem(input, 50)).created).toBe(false);
    const again = await store.addItem({ ...input, expiresAt: 10000 }, 200); expect(again.created).toBe(true); expect(again.item.id).not.toBe(first.item.id); expect((await store.unseen("p1", 200)).map(i => i.id)).toEqual([again.item.id]);
  });
});
