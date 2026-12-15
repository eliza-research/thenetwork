import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-signals-padded-person", () => {
  test("notify-store-signals-padded-person", async () => {
    { const store = new MemoryNotifyStore(); await store.setActive("p1", "claude", true); await expect(store.signals(" p1 ")).resolves.toHaveLength(1); }
    { await expect(store.signals("p2")).resolves.toEqual([]); }
  });
});
