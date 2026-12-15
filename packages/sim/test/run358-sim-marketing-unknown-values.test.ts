import { describe, expect, test } from "vitest";
import { renderMarketingTemplate } from "../src/marketingTemplates.ts";

describe("sim-marketing-unknown-values", () => {
  test("sim-marketing-unknown-values", () => {
    { expect(() => renderMarketingTemplate({ platform: "x", role: "applicant", sentiment: "bogus", seedKey: "s" } as never)).not.toThrow(); expect(renderMarketingTemplate({ platform: "x", role: "applicant", sentiment: "bogus", desireLane: "bogus", seedKey: "s" } as never).text).not.toContain("undefined"); expect(() => renderMarketingTemplate({ platform: "x", role: "vip", sentiment: "warm", vipSubtype: "bogus", seedKey: "s" } as never)).not.toThrow(); }
    { expect(renderMarketingTemplate({ platform: "x", role: "applicant", sentiment: "warm", seedKey: "s" }).text.length).toBeGreaterThan(0); }
  });
});
