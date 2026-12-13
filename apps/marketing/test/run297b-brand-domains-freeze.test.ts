import { describe, expect, test } from "vitest";
import { BRAND_DISPLAY_NAMES, BRAND_DOMAINS, BRAND_SHORT_DOMAINS, marketingLeakAllowlist } from "../src/constants.ts";

describe("marketing brand tables", () => {
  test("brand domains and display names cannot be mutated through their exports", () => {
    expect(Object.isFrozen(BRAND_DOMAINS)).toBe(true);
    expect(Object.isFrozen(BRAND_SHORT_DOMAINS)).toBe(true);
    expect(Object.isFrozen(BRAND_DISPLAY_NAMES)).toBe(true);
    expect(() => {
      (BRAND_DOMAINS as Record<string, string>).ntwrk = "evil.example";
    }).toThrow();
    expect(marketingLeakAllowlist()).toContain(`https://${BRAND_DOMAINS.ntwrk}`);
  });
});
