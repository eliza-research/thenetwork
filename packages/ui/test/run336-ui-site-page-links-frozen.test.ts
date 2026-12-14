import { describe, expect, test } from "vitest";
import { sitePageLinks } from "../src/brand/landing.ts";

describe("ui-site-page-links-frozen", () => {
  test("ui-site-page-links-frozen", () => {
    expect(Object.isFrozen(sitePageLinks)).toBe(true); expect(Object.isFrozen(sitePageLinks.PrivacyPage)).toBe(true);
    expect(sitePageLinks.PrivacyPage?.href).toBe("/privacy");
  });
});
