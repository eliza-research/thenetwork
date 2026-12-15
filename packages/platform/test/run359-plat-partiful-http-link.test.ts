import { describe, expect, test } from "vitest";
import { normalizeVerifiedPartifulUrl } from "../src/external-recs/events.ts";

describe("plat-partiful-http-link", () => {
  test("plat-partiful-http-link", () => {
    expect(normalizeVerifiedPartifulUrl("http://partiful.com/e/abc123")).toBe("https://partiful.com/e/abc123");
  });
});
