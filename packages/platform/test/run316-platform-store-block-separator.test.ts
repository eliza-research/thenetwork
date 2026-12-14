import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-store-block-separator", () => {
  test("platform-store-block-separator", () => {
    const s = new MemoryPeopleStore();
    await s.block("a:b", "c", "slop", 1);
    await expect(s.isBlocked("a", "b:c")).resolves.toBe(false);
    await expect(s.isBlocked("a:b", "c")).resolves.toBe(true);
  });
});
