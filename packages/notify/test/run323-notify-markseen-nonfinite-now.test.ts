import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-markseen-nonfinite-now", async () => {
  test("notify-markseen-nonfinite-now", () => {
    const store = new MemoryNotifyStore();
    const input = { personId: "p1", app: "ntwrk", eventType: "e", subjectId: "s", urgency: "normal", summary: "hi" } as never;
    const { item } = await store.addItem(input, 1000);
    await expect(store.markSeen("p1", "web", Number.NaN)).rejects.toThrow(RangeError);
    expect(await store.unseen("p1", 2000)).toHaveLength(1);
    expect(await store.markSeen("p1", "web", 2000)).toEqual([item.id]);
  });
});
