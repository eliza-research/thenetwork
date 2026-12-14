import { describe, expect, test } from "vitest";
import { LIMITS, TTL } from "../src/handler.ts";

describe("mcp-handler-ttl-limits-freeze", () => {
  test("mcp-handler-ttl-limits-freeze", () => {
    expect(() => { (TTL as { accessMs: number }).accessMs = 999999999; }).toThrow(); expect(TTL.accessMs).toBe(15 * 60_000); expect(Object.isFrozen(LIMITS)).toBe(true);
    expect(TTL.codeMs).toBe(5 * 60_000); expect(LIMITS.authorizePerIpHour).toBe(60);
  });
});
