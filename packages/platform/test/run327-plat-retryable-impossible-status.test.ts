import { describe, expect, test } from "vitest";
import { retryable } from "../src/photos.ts";

describe("plat-retryable-impossible-status", () => {
  test("plat-retryable-impossible-status", () => {
    expect(retryable({ status: 600 })).toBe(false); expect(retryable({ status: 999 })).toBe(false);
    expect(retryable({ status: 503 })).toBe(true); expect(retryable({ status: 429 })).toBe(true);
  });
});
