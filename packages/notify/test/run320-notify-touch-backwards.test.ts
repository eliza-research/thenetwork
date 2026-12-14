import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-touch-backwards", () => {
  test("notify-touch-backwards", async () => {
    const store = new MemoryNotifyStore();
    await store.touch("p1", "claude", 10000);
    await store.touch("p1", "claude", 1000);
    expect((await store.signals("p1"))[0]?.lastUsedAt).toBe(10000);
    await store.touch("p1", "claude", 20000);
    expect((await store.signals("p1"))[0]?.lastUsedAt).toBe(20000);
  });
});
