import { describe, expect, test } from "vitest";
import { retryable } from "../src/photos.ts";

describe("plat-retryable-status-string", () => {
  test("plat-retryable-status-string", () => {
    expect(retryable({ status: "503" })).toBe(true);
    expect(retryable({ status: "429" })).toBe(true);
    expect(retryable({ status: 404 })).toBe(false);
    expect(retryable({ status: 999 })).toBe(false);
  });
});
