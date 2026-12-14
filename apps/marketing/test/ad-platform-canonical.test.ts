import { expect, test } from "vitest";
import { normalizeAdPlatform } from "../src/adapters/ads.ts";

test("a hyphenated or spaced ad platform name is the platform it names", () => {
  expect(normalizeAdPlatform("meta-ads")).toBe("meta_ads");
  expect(normalizeAdPlatform("Google Ads")).toBe("google_ads");
  expect(normalizeAdPlatform("tiktok ads")).toBe("tiktok_ads");
  expect(normalizeAdPlatform("reddit-ads")).toBe("reddit_ads");
  expect(normalizeAdPlatform("x-ads")).toBe("x_ads");
  expect(normalizeAdPlatform("meta_ads")).toBe("meta_ads");
  expect(normalizeAdPlatform("snapchat")).toBeNull();
});
