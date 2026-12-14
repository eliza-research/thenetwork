import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-getitems-nonarray", () => {
  test("notify-getitems-nonarray", async () => {
    const input = (subjectId: string) => ({ personId: "p1", app: "friends", eventType: "intro", subjectId, urgency: "normal", summary: "hi" }) as never; const store = new MemoryNotifyStore(); const { item } = await store.addItem(input("s1"), 1000); expect(await store.getItems(item.id as never)).toEqual([]); expect(await store.getItems(null as never)).toEqual([]);
    expect((await store.getItems([item.id])).length).toBe(1);
  });
});
