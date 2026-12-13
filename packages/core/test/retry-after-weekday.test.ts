import { describe, expect, it } from "vitest";
import { parseRetryAfterHeader } from "../src/pacing/aimd.ts";
describe("parseRetryAfterHeader forms", () => {
  it("rejects fractional seconds and a mismatched weekday", () => {
    const now = Date.UTC(2026, 11, 13);
    expect(parseRetryAfterHeader("1.5", now)).toBeUndefined();
    expect(parseRetryAfterHeader("2", now)).toBe(2000);
    expect(parseRetryAfterHeader("Mon, 01 Jan 2027 00:00:00 GMT", now)).toBeUndefined();
    expect(parseRetryAfterHeader("Fri, 01 Jan 2027 00:00:00 GMT", now)).toBeGreaterThan(0);
  });
});
