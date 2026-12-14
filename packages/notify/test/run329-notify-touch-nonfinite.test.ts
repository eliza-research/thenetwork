import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-touch-nonfinite", () => {
  test("notify-touch-nonfinite", async () => {
    const store = new MemoryNotifyStore(); await store.touch("p1", "claude", Number.NaN); expect(await store.signals("p1")).toEqual([]);
    await store.touch("p1", "claude", 1000); expect((await store.signals("p1"))[0]?.lastUsedAt).toBe(1000);
  });
});
