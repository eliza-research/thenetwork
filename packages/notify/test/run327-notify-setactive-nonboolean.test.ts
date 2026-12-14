import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-setactive-nonboolean", () => {
  test("notify-setactive-nonboolean", async () => {
    const store = new MemoryNotifyStore();
    await expect(store.setActive("p1", "claude", "false" as never)).rejects.toThrow(/boolean/); expect(await store.signals("p1")).toEqual([]);
    await store.setActive("p1", "claude", true); expect((await store.signals("p1"))[0]?.active).toBe(true);
  });
});
