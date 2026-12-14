import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-markseen-bare-id", () => {
  test("notify-markseen-bare-id", async () => {
    const store = new MemoryNotifyStore(); const { item } = await store.addItem({ personId: "p1", app: "friends", eventType: "plan", subjectId: "dinner", urgency: "normal", summary: "Dinner" }, 1000); expect(await store.markSeen("p1", "web", 2000, item.id as never)).toEqual([item.id]);
    expect(await store.unseen("p1", 3000)).toEqual([]);
  });
});
