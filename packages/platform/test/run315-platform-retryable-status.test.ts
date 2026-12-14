import { describe, expect, test } from "vitest";
import { retryable } from "../src/photos.ts";

describe("platform-retryable-status", () => {
  test("platform-retryable-status", () => {
    expect(retryable({ status: 500.5 })).toBe(false);
    expect(retryable({ status: 503 })).toBe(true);
    expect(retryable({ status: 404 })).toBe(false);
  });
});
