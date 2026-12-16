import { describe, expect, test } from "vitest";
import { marketingCityDisplay, renderMarketingTemplate } from "../src/marketingTemplates.ts";

describe("sim-marketing-padded-city-name", () => {
  test("sim-marketing-padded-city-name", () => {
    expect(marketingCityDisplay(" chicago ")).toBe("Chicago");
    expect(marketingCityDisplay("New  York City")).toBe("NYC");
    expect(marketingCityDisplay("   ")).toBe("NYC");
    expect(marketingCityDisplay("New York City")).toBe("NYC");
    expect(marketingCityDisplay("Denver")).toBe("Denver");
    const out = renderMarketingTemplate({ platform: "x", role: "creator", sentiment: "referral", city: "New  York City", seedKey: "k" } as never); expect(out.metadata.city).toBe("NYC");
  });
});
