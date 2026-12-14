import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-getitems-duplicates", () => {
  test("notify-getitems-duplicates", async () => {
    const store = new MemoryNotifyStore(); const { item } = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "question", subjectId: "s1", urgency: "normal", summary: "hi" }, 1000);
    expect((await store.getItems([item.id, item.id])).map(i => i.id)).toEqual([item.id]); expect((await store.getItems([item.id, "inb_999"])).length).toBe(1);
  });
});
