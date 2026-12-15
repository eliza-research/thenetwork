import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-blank-person-signals", () => {
  test("notify-blank-person-signals", async () => {
    const store = new MemoryNotifyStore(); await store.setActive("  ", "claude", true); await store.touch("", "claude", 1000); expect(await store.signals("  ")).toEqual([]); expect(await store.signals("")).toEqual([]);
    await store.setActive("p1", "claude", true); expect((await store.signals("p1")).length).toBe(1);
  });
});
