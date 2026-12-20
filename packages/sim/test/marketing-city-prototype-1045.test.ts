import { describe, expect, test } from "vitest";
import { renderBrandOutreachTemplate, renderMarketingTemplate } from "../src/marketingTemplates.ts";

describe("marketing template city display", () => {
  test("a city named like an Object.prototype member passes through as written", () => {
    const res = renderMarketingTemplate({ platform: "sms", role: "social_user", sentiment: "warm", city: "constructor", seedKey: "proto-city" });
    expect(res.metadata.city).toBe("constructor");
    expect(res.text).toContain("in constructor.");
    expect(res.text).not.toContain("function Object");
  });

  test("__proto__ is not resolved through the prototype either", () => {
    const res = renderMarketingTemplate({ platform: "sms", role: "social_user", sentiment: "warm", city: "__proto__", seedKey: "proto-city" });
    expect(res.metadata.city).toBe("__proto__");
    expect(res.text).toContain("in __proto__.");
  });

  test("brand outreach keeps an unknown prototype-named city literal", () => {
    const text = renderBrandOutreachTemplate({ persona: "venn", city: "constructor", desireLane: "friendship_belonging", linkUrl: "https://example.test", seedKey: "proto-city" });
    expect(text).toContain("in constructor");
    expect(text).not.toContain("function Object");
  });

  test("known cities still use their display name", () => {
    const res = renderMarketingTemplate({ platform: "sms", role: "social_user", sentiment: "warm", city: "nyc", seedKey: "proto-city" });
    expect(res.metadata.city).toBe("NYC");
    expect(res.text).toContain("in NYC.");
  });
});
