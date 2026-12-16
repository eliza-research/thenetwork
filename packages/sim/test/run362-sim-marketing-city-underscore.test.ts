import { describe, expect, test } from "vitest";
import { renderMarketingTemplate } from "../src/marketingTemplates.ts";

describe("sim-marketing-city-underscore", () => {
  test("sim-marketing-city-underscore", () => {
    { const out = renderMarketingTemplate({ platform: "x", role: "creator", sentiment: "referral", city: "new_york", seedKey: "k" } as never); expect(out.text).not.toContain("new_york"); const sf = renderMarketingTemplate({ platform: "x", role: "creator", sentiment: "referral", city: "san-francisco", seedKey: "k" } as never); expect(sf.text).not.toContain("san-francisco"); }
    { const out = renderMarketingTemplate({ platform: "x", role: "creator", sentiment: "referral", city: "chicago", seedKey: "k" } as never); expect(out.text.length).toBeGreaterThan(0); }
  });
});
