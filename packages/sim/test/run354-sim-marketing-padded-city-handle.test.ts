import { describe, expect, test } from "vitest";
import { renderMarketingTemplate } from "../src/marketingTemplates.ts";

describe("sim-marketing-padded-city-handle", () => {
  test("sim-marketing-padded-city-handle", () => {
    { const out = renderMarketingTemplate({ platform: "x", role: "applicant", sentiment: "curious", city: " nyc ", handle: "@@maya", seedKey: "s" } as never); expect(JSON.stringify(out)).not.toContain("@@"); expect(JSON.stringify(out)).not.toContain(" nyc "); }
    { const out = renderMarketingTemplate({ platform: "x", role: "applicant", sentiment: "curious", city: "nyc", handle: "maya", seedKey: "s" } as never); expect(JSON.stringify(out).length).toBeGreaterThan(10); }
  });
});
