import { describe, expect, test } from "vitest";
import { parseAttribution } from "../src/accounts.ts";

describe("plat-attribution-utm-snake", () => {
  test("plat-attribution-utm-snake", () => {
    const attr = parseAttribution({ utm_source: "poster", utm_campaign: "launch" });
    expect(attr).toEqual({ utmSource: "poster", utmCampaign: "launch" });
  });
});
