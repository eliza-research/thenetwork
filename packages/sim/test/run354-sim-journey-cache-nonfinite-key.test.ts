import { describe, expect, test } from "vitest";
import { hashRequestKey } from "../src/journeys/llmCache.ts";

describe("sim-journey-cache-nonfinite-key", () => {
  test("sim-journey-cache-nonfinite-key", () => {
    { expect(hashRequestKey("u", { temperature: NaN })).not.toBe(hashRequestKey("u", { temperature: null })); expect(hashRequestKey("u", { temperature: Infinity })).not.toBe(hashRequestKey("u", { temperature: NaN })); }
    { expect(hashRequestKey("u", { a: 1, b: 2 })).toBe(hashRequestKey("u", { b: 2, a: 1 })); }
  });
});
