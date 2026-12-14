import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-hit-blank-bucket", () => {
  test("mcp-store-hit-blank-bucket", async () => {
    const store = new MemoryOAuthStore();
    await expect(store.hit("  ", 60000, 0)).rejects.toThrow(/bucket/);
    expect(await store.hit("ip:1", 60000, 0)).toBe(1); expect(await store.hit("ip:1", 60000, 1000)).toBe(2);
  });
});
