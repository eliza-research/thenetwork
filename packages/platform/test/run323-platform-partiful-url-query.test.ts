import { describe, expect, test } from "vitest";
import { normalizeVerifiedPartifulUrl } from "../src/external-recs/events.ts";

describe("platform-partiful-url-query", () => {
  test("platform-partiful-url-query", () => {
    expect(normalizeVerifiedPartifulUrl("https://partiful.com/e/abc123?utm_source=share")).toBe("https://partiful.com/e/abc123");
    expect(normalizeVerifiedPartifulUrl("https://partiful.com/e/abc123")).toBe("https://partiful.com/e/abc123");
    expect(normalizeVerifiedPartifulUrl("https://example.com/e/abc123")).toBeNull();
  });
});
