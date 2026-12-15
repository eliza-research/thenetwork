import { describe, expect, test } from "vitest";
import { parseRetryAfterHeader } from "../src/pacing/aimd.ts";

describe("core-aimd-retry-after-fractional", () => {
  test("core-aimd-retry-after-fractional", () => {
    { expect(parseRetryAfterHeader("1.5", 1000)).toBeUndefined(); expect(parseRetryAfterHeader("0.5", 1000)).toBeUndefined(); }
    { expect(parseRetryAfterHeader("2", 1000)).toBe(2000); expect(parseRetryAfterHeader("0", 1000)).toBe(0); }
  });
});
