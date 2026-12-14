import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-markseen-surface", () => {
  test("notify-markseen-surface", async () => {
    const input = (subjectId: string) => ({ personId: "p1", app: "friends", eventType: "intro", subjectId, urgency: "normal", summary: "hi" }) as never; const store = new MemoryNotifyStore(); const { item } = await store.addItem(input("s1"), 1000); expect(await store.markSeen("p1", "bogus" as never, 2000)).toEqual([]); expect((await store.unseen("p1", 2000)).length).toBe(1);
    expect(await store.markSeen("p1", "claude", 2000)).toEqual([item.id]); expect((await store.unseen("p1", 2000)).length).toBe(0);
  });
});
