import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-unseen-nan-now", () => {
  test("notify-unseen-nan-now", () => {
    const store = new MemoryNotifyStore();
    await store.addItem({ personId: "p1", app: "ntwrk", eventType: "e", subjectId: "s", urgency: "normal", summary: "hi", expiresAt: 1000 } as never, 500);
    await expect(store.unseen("p1", Number.NaN)).resolves.toEqual([]);
    await expect(store.unseen("p1", 500)).resolves.toHaveLength(1);
  });
});
