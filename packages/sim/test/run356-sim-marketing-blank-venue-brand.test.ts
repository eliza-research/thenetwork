import { describe, expect, test } from "vitest";
import { renderMarketingTemplate } from "../src/marketingTemplates.ts";

describe("sim-marketing-blank-venue-brand", () => {
  test("sim-marketing-blank-venue-brand", () => {
    { const texts = Array.from({ length: 24 }, (_, i) => renderMarketingTemplate({ platform: "email", role: "bd_venue", sentiment: "warm", venueName: " ", brandName: " ", seedKey: `s${i}` }).text); expect(texts.some((t) => t.includes("Neighborhood Roasters"))).toBe(true); expect(texts.join(" ")).not.toContain("at  on"); }
    { const out = renderMarketingTemplate({ platform: "email", role: "bd_venue", sentiment: "warm", venueName: "Blue Door", seedKey: "s" }); expect(out.text.length).toBeGreaterThan(10); }
  });
});
