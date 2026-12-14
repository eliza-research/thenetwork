// spec/sitePages.md, "Every site serves public pages and each special page has one site"
import { describe, expect, test } from "vitest";
import { pageIsNoindex } from "../src/site.ts";

describe("pageIsNoindex", () => {
  test("every page of a staging build is noindex, so staging copy cannot compete with production", () => {
    for (const page of ["LandingPage", "PrivacyPage", "TermsPage", "JoinPage", "NotFoundPage", "UpdateHandoffPage"] as const) {
      expect(pageIsNoindex(page, "staging.example.com"), page).toBe(true);
    }
  });

  test("production keeps the public pages indexable and the one-step pages noindex", () => {
    for (const page of ["LandingPage", "PrivacyPage", "TermsPage", "JoinPage"] as const) {
      expect(pageIsNoindex(page, ""), page).toBe(false);
    }
    for (const page of ["PhonePage", "LanesPage", "HomeHelpPage", "PhotosAddPage", "PhotosCheckPage", "PhotosMinePage", "PhotosViewPage"] as const) {
      expect(pageIsNoindex(page, ""), page).toBe(true);
    }
  });
});
