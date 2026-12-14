import { describe, expect, test } from "vitest";
import { sitePageLinks } from "../src/brand/landing.ts";

describe("ui-landing-sitepage-links-freeze", () => {
  test("ui-landing-sitepage-links-freeze", () => {
    expect(Object.isFrozen(sitePageLinks)).toBe(true); expect(Object.isFrozen(sitePageLinks.PrivacyPage)).toBe(true); expect(() => { (sitePageLinks.PrivacyPage as { href: string }).href = "https://evil.example"; }).toThrow(); expect(sitePageLinks.PrivacyPage?.href).toBe("/privacy");
    expect(sitePageLinks.TermsPage?.label).toBe("Terms");
  });
});
