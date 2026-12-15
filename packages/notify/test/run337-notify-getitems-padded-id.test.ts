import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-getitems-padded-id", () => {
  test("notify-getitems-padded-id", async () => {
    const store = new MemoryNotifyStore(); const { item } = await store.addItem({ personId: "p1", app: "friends", eventType: "plan", subjectId: "dinner", urgency: "normal", summary: "Dinner" }, 1000); expect((await store.getItems([` ${item.id} `])).map(i => i.id)).toEqual([item.id]);
    expect((await store.getItems([item.id])).length).toBe(1); expect(await store.getItems(["inb_999"])).toEqual([]);
  });
});
