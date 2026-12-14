import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-hit-window", () => {
  test("mcp-store-hit-window", () => {
    await expect(new MemoryOAuthStore().hit("b", 0, 1000)).rejects.toThrow("positive finite");
    await expect(new MemoryOAuthStore().hit("b", Number.NaN, 1000)).rejects.toThrow("positive finite");
  });
});
