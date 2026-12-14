import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-setactive-touch-surface", () => {
  test("notify-setactive-touch-surface", async () => {
    const store = new MemoryNotifyStore(); await store.setActive("p1", "bogus" as never, true); await store.touch("p1", "bogus" as never, 1000); expect(await store.signals("p1")).toEqual([]);
    await store.setActive("p1", "claude", true); const sigs = await store.signals("p1"); expect(sigs.length).toBe(1); expect(sigs[0]?.active).toBe(true);
  });
});
