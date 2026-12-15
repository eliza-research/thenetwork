import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-hit-nonfinite-at", () => {
  test("mcp-hit-nonfinite-at", async () => {
    const store = new MemoryOAuthStore();
    await expect(store.hit("b", 60000, NaN)).rejects.toThrow("finite");
    await expect(store.hit("b", 60000, -1)).rejects.toThrow("finite");
    expect(await store.hit("b", 60000, 1000)).toBe(1); expect(await store.hit("b", 60000, 2000)).toBe(2);
    await expect(store.hit("w", 0, 1000)).rejects.toThrow("window"); await expect(store.hit("w", NaN, 1000)).rejects.toThrow("window"); expect(await store.hit("w", 60000, 1000)).toBe(1);
  });
});
