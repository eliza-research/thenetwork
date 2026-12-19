import { describe, expect, test } from "vitest";
import { parseRetryAfterHeader } from "../src/pacing/aimd.ts";

describe("parseRetryAfterHeader weekday", () => {
  // 30 Nov 2026 is a Monday.
  const now = Date.UTC(2026, 10, 30, 18, 0, 0);

  test("a weekday that contradicts the date is not the date it claims", () => {
    expect(parseRetryAfterHeader("Tue, 30 Nov 2026 18:00:45 GMT", now)).toBeUndefined();
    expect(parseRetryAfterHeader("Tuesday, 30-Nov-26 18:00:45 GMT", now)).toBeUndefined();
    expect(parseRetryAfterHeader("Tue Nov 30 18:00:45 2026", now)).toBeUndefined();
  });

  test("the true weekday still parses in every HTTP-date form", () => {
    expect(parseRetryAfterHeader("Mon, 30 Nov 2026 18:00:45 GMT", now)).toBe(45_000);
    expect(parseRetryAfterHeader("Monday, 30-Nov-26 18:00:45 GMT", now)).toBe(45_000);
    expect(parseRetryAfterHeader("Mon Nov 30 18:00:45 2026", now)).toBe(45_000);
  });
});
