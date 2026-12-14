import { describe, expect, test } from "vitest";
import { NO_STORE, json } from "../src/util.ts";

describe("mcp-no-store-frozen", () => {
  test("mcp-no-store-frozen", () => {
    expect(Object.isFrozen(NO_STORE)).toBe(true);
    expect(json(200, { ok: true }).headers.get("cache-control")).toBe("no-store");
  });
});
