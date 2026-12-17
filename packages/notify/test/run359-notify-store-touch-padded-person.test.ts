import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-touch-padded-person", () => {
  test("notify-store-touch-padded-person", async () => {
    const store = new MemoryNotifyStore();
    await store.setActive("p1", "claude", true);
    await store.touch(" p1 ", "claude", 1000);
    const sigs = await store.signals("p1");
    expect(sigs).toHaveLength(1);
    expect(sigs[0]?.lastUsedAt).toBe(1000);
    expect(await store.signals("p2")).toEqual([]);
  });
});
