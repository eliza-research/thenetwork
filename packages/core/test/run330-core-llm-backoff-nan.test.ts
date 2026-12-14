import { describe, expect, test } from "vitest";
import { backoffMs } from "../src/llm.ts";

describe("core-llm-backoff-nan", () => {
  test("core-llm-backoff-nan", () => {
    expect(backoffMs(Number.NaN, 1000, undefined, () => 0.5)).toBe(750); expect(backoffMs(0, -5, undefined, () => 0.5)).toBe(750); expect(backoffMs(0, 1000, undefined, () => Number.NaN)).toBe(750);
    expect(backoffMs(2, 1000, undefined, () => 1)).toBe(4000); expect(backoffMs(0, 1000, 5000, () => 0)).toBe(5000);
  });
});
