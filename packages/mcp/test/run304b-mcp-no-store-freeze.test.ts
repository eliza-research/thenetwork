import { describe, expect, test } from "vitest";
import { json, NO_STORE } from "../src/util.ts";

describe("mcp no-store freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(NO_STORE)).toBe(true);
    expect(() => (NO_STORE as Record<string, string>)["cache-control"] = "public").toThrow();
    expect(json(200, {}).headers.get("cache-control")).toBe("no-store");
  });
});
