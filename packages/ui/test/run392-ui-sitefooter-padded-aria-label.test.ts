import { describe, expect, test } from "vitest";
import { siteFooterLabelOf } from "../src/components/SiteFooter.tsx";

describe("ui-sitefooter-padded-aria-label", () => {
  test("ui-sitefooter-padded-aria-label", () => {
    expect(siteFooterLabelOf("  Site links  ")).toBe("Site links");
    expect(siteFooterLabelOf("   ")).toBeUndefined(); expect(siteFooterLabelOf(undefined)).toBeUndefined(); expect(siteFooterLabelOf("Site links")).toBe("Site links");
  });
});
