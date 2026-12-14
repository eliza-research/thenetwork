import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-nonfinite-expiry", () => {
  test("notify-store-nonfinite-expiry", () => {
    const store = new MemoryNotifyStore();
    await expect(store.addItem({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "normal", summary: "hi", expiresAt: NaN }, 0)).rejects.toThrow(/expiresAt/);
  });
});
