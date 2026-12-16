import { describe, expect, test } from "vitest";
import { renderMarketingTemplate } from "../src/marketingTemplates.ts";

describe("sim-marketing-padded-city-name", () => {
  test("sim-marketing-padded-city-name", () => {
    const out = renderMarketingTemplate({ platform: "x", role: "creator", sentiment: "referral", city: " chicago ", seedKey: "k" } as never); expect(out.metadata.city).toBe("Chicago"); const nyc = renderMarketingTemplate({ platform: "x", role: "creator", sentiment: "referral", city: "New York City", seedKey: "k" } as never); expect(nyc.metadata.city).toBe("NYC");
    expect(out.metadata.city).toBe("Chicago");
    const blank = renderMarketingTemplate({ platform: "x", role: "creator", sentiment: "referral", city: "   ", seedKey: "k" } as never); expect(blank.metadata.city).toBe("NYC");
  });
});
