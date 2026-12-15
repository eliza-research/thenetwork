import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-additem-born-seen", () => {
  test("notify-additem-born-seen", async () => {
    { const store = new MemoryNotifyStore(); const r = await store.addItem({ ...{ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, seenAt: 500, seenOn: "web", notifiedAt: 500, deliveryId: "d0" } as never, 1000); expect(r.item.seenAt).toBeUndefined(); expect(r.item.notifiedAt).toBeUndefined(); await expect(store.unseen("p1", 2000)).resolves.toHaveLength(1); await expect(store.peopleWithPending(2000)).resolves.toEqual(["p1"]); }
    { const store2 = new MemoryNotifyStore(); await store2.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store2.unseen("p1", 2000)).resolves.toHaveLength(1); }
  });
});
