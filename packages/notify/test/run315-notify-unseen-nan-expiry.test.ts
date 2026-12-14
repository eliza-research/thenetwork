import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-unseen-nan-expiry", () => {
  test("notify-unseen-nan-expiry", () => {
    const s = new MemoryNotifyStore();
    await s.addItem({ personId: "p1", app: "ntwrk", eventType: "x", subjectId: "s1", urgency: "normal", summary: "hi", expiresAt: Number.NaN }, 0);
    expect(await s.unseen("p1", 1_000)).toHaveLength(0);
  });
});
