import { describe, expect, it } from "vitest";
import { parseAttribution, parseJoin } from "../src/accounts.ts";

const consent = { sms: true };
describe("accounts join normalisation", () => {
  it("accepts padded join fields and dedupes interests", () => {
    const out = parseJoin({ firstName: "Maya", birthdate: " 2000-01-01 ", consent, zip: " 10001-1234 ", domains: [" Dating "], interests: [" Hiking ", "hiking"], phoneLineType: "mobile virtual" });
    expect(out?.zip).toBe("10001");
    expect(out?.domains).toEqual(["dating"]);
    expect(out?.interests).toEqual(["Hiking"]);
    expect(out?.phoneLineType).toBe("mobile_virtual");
  });
  it("refuses protocol-relative landing paths", () => {
    expect(parseAttribution({ landingPath: "//evil.example" })).toBe("invalid");
    expect(parseAttribution({ landingPath: "/join" })).toEqual({ landingPath: "/join" });
  });
});
