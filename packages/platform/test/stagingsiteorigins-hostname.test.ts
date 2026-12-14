import { describe, expect, it } from "vitest";
import { stagingSiteOrigins } from "../src/apps.ts";

const envFor = (origin: string) => ({
  PLATFORM_ENV: "staging",
  STAGING_SITE_ORIGINS: JSON.stringify({ slop: origin }),
});

describe("stagingSiteOrigins hostname", () => {
  it("refuses an origin whose hostname has an invalid DNS label", () => {
    for (const origin of [
      "https://_staging.example.com",
      "https://-staging.example.com",
      "https://staging-.example.com",
      "https://staging..example.com",
    ]) {
      expect(() => stagingSiteOrigins(envFor(origin))).toThrow(/exact HTTPS origins/);
    }
  });

  it("still accepts a valid staging hostname", () => {
    expect(stagingSiteOrigins(envFor("https://staging-1.example.com"))).toEqual({
      slop: "https://staging-1.example.com",
    });
  });
});
