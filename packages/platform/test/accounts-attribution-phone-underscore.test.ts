import { describe, expect, test } from "vitest";
import { parseAttribution } from "../src/accounts.ts";

describe("parseAttribution phone-shaped values", () => {
  test("underscore and colon separated phone numbers are invalid", () => {
    expect(parseAttribution({ utmCampaign: "launch_212_555_0101" })).toBe("invalid");
    expect(parseAttribution({ utmCampaign: "launch:212:555:0101" })).toBe("invalid");
    expect(parseAttribution({ ref: "+1_212_555_0101" })).toBe("invalid");
    expect(parseAttribution({ utmTerm: "212_555_0101" })).toBe("invalid");
    expect(parseAttribution({ utmCampaign: "launch_2026_12_21_212_555_0101" })).toBe("invalid");
  });

  test("ordinary campaign values still parse", () => {
    expect(parseAttribution({ utmCampaign: "launch_2026_nyc" })).toEqual({ utmCampaign: "launch_2026_nyc" });
    expect(parseAttribution({ utmCampaign: "spring:nyc:2026" })).toEqual({ utmCampaign: "spring:nyc:2026" });
    expect(parseAttribution({ utmCampaign: "launch:2026:12:21:30" })).toEqual({ utmCampaign: "launch:2026:12:21:30" });
    expect(parseAttribution({ utmCampaign: "launch_2026_12_21_123" })).toEqual({ utmCampaign: "launch_2026_12_21_123" });
    expect(parseAttribution({ utmCampaign: "launch:2026:12:21:30:45" })).toEqual({ utmCampaign: "launch:2026:12:21:30:45" });
    expect(parseAttribution({ qrBatch: "batch_12345" })).toEqual({ qrBatch: "batch_12345", qrCode: "batch_12345" });
  });
});
