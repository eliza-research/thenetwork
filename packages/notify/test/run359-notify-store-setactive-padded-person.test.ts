import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-setactive-padded-person", () => {
  test("notify-store-setactive-padded-person", async () => {
    const store = new MemoryNotifyStore();
    await store.setActive(" p1 ", "claude", true);
    const sigs = await store.signals("p1");
    expect(sigs).toHaveLength(1);
    expect(sigs[0]?.active).toBe(true);
    expect(await store.signals("p2")).toEqual([]);
  });
});
