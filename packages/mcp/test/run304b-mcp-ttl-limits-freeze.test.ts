import { describe, expect, test } from "vitest";
import { LIMITS, TTL } from "../src/handler.ts";

describe("mcp ttl/limits freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(TTL)).toBe(true);
    expect(Object.isFrozen(LIMITS)).toBe(true);
    expect(() => (TTL as { grantMs: number }).grantMs = 999999999999).toThrow();
    expect(TTL.accessMs).toBe(15 * 60_000);
    expect(LIMITS.authorizePerIpHour).toBe(60);
  });
});
