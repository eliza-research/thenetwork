import { describe, expect, test } from "vitest";
import { normalizeAdPlatform } from "../src/adapters/ads.ts";

describe("normalizeAdPlatform", () => {
  test("a hyphen or space separator names the same platform as the underscore form", () => {
    expect(normalizeAdPlatform("google-ads")).toBe("google_ads");
    expect(normalizeAdPlatform("Google Ads")).toBe("google_ads");
    expect(normalizeAdPlatform("tik-tok-ads")).toBeNull();
    expect(normalizeAdPlatform("tiktok ads")).toBe("tiktok_ads");
    expect(normalizeAdPlatform("meta_ads")).toBe("meta_ads");
    expect(normalizeAdPlatform("unknown-ads")).toBeNull();
  });
});
