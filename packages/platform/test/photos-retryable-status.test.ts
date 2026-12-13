import { describe, expect, it } from "vitest";
import { retryable } from "../src/photos.ts";
describe("retryable status", () => {
  it("600 and fractional statuses are not server errors, '429' is", () => {
    expect(retryable({ status: 600 })).toBe(false);
    expect(retryable({ status: 500.5 })).toBe(false);
    expect(retryable({ status: "429" })).toBe(true);
    expect(retryable({ status: 503 })).toBe(true);
    expect(retryable({ status: 404 })).toBe(false);
  });
});
