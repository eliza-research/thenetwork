import { describe, expect, test } from "vitest";
import { renderMarketingTemplate } from "../src/marketingTemplates.ts";

describe("sim-marketing-handle-double-at", () => {
  test("sim-marketing-handle-double-at", () => {
    { const out = renderMarketingTemplate({ platform: "x", role: "creator", sentiment: "referral", handle: "@@maya", seedKey: "k" } as never); expect(out.text).not.toContain("@@"); const blank = renderMarketingTemplate({ platform: "x", role: "creator", sentiment: "referral", handle: "  ", seedKey: "k" } as never); expect(blank.text).not.toContain("@ _pal"); }
    { const out = renderMarketingTemplate({ platform: "x", role: "creator", sentiment: "referral", handle: "maya", seedKey: "k" } as never); expect(out.text).toContain("@maya_pal"); }
  });
});
