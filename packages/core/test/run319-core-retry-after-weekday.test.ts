import { describe, expect, test } from "vitest";
import { parseRetryAfterHeader } from "../src/pacing/aimd.ts";

describe("core-retry-after-weekday", () => {
  test("core-retry-after-weekday", () => {
    const now = Date.UTC(2026, 10, 20);
    expect(parseRetryAfterHeader("Mon, 21 Nov 2026 00:00:00 GMT", now)).toBeUndefined();
    expect(parseRetryAfterHeader("Sat, 21 Nov 2026 00:00:00 GMT", now)).toBe(86_400_000 > 900_000 ? 900_000 : 86_400_000);
  });
});
