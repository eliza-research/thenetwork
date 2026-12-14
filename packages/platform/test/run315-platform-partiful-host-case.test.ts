import { describe, expect, test } from "vitest";
import { normalizeVerifiedPartifulUrl } from "../src/external-recs/events.ts";

describe("platform-partiful-host-case", () => {
  test("platform-partiful-host-case", () => {
    expect(normalizeVerifiedPartifulUrl("https://PARTIFUL.COM/e/AbC123")).toBe("https://partiful.com/e/AbC123");
  });
});
