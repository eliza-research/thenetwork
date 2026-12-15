import { describe, expect, test } from "vitest";
import { SiteFooter } from "../src/components/SiteFooter.tsx";

describe("ui-sitefooter-duplicate-pages", () => {
  test("ui-sitefooter-duplicate-pages", () => {
    const out = JSON.stringify(SiteFooter({ pages: ["PrivacyPage", "PrivacyPage", "TermsPage"] as never, origin: "https://slop.date/" })); expect(out).toContain("https://slop.date/privacy"); expect(out).not.toContain("slop.date//privacy"); expect(out.split("Privacy").length - 1).toBe(1);
    expect(JSON.stringify(SiteFooter({}))).toContain("/privacy");
  });
});
