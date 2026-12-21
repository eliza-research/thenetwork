import { describe, expect, test } from "vitest";
import { parseAttribution } from "../src/accounts.ts";

describe("parseAttribution phone-shaped values", () => {
  test("underscore and colon separated phone numbers are invalid", () => {
    expect(parseAttribution({ utmCampaign: "launch_212_555_0101" })).toBe("invalid");
    expect(parseAttribution({ utmCampaign: "launch:212:555:0101" })).toBe("invalid");
    expect(parseAttribution({ ref: "+1_212_555_0101" })).toBe("invalid");
    expect(parseAttribution({ utmTerm: "212_555_0101" })).toBe("invalid");
  });

  test("ordinary campaign values still parse", () => {
    expect(parseAttribution({ utmCampaign: "launch_2026_nyc" })).toEqual({ utmCampaign: "launch_2026_nyc" });
    expect(parseAttribution({ utmCampaign: "spring:nyc:2026" })).toEqual({ utmCampaign: "spring:nyc:2026" });
    expect(parseAttribution({ qrBatch: "batch_12345" })).toEqual({ qrBatch: "batch_12345", qrCode: "batch_12345" });
  });
});
