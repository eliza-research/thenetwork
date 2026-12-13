import { describe, expect, it } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("MemoryNotifyStore.touch monotonicity", () => {
  it("ignores stale and non-finite touches", async () => {
    const store = new MemoryNotifyStore();
    await store.touch("p1", "claude", 1000);
    await store.touch("p1", "claude", 500);
    await store.touch("p1", "claude", NaN);
    const signals = await store.signals("p1");
    expect(signals[0]?.lastUsedAt).toBe(1000);
    await store.touch("p1", "claude", 1500);
    expect((await store.signals("p1"))[0]?.lastUsedAt).toBe(1500);
  });
});
