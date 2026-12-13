import { describe, expect, test } from "vitest";
import { normalizeAdPlatform } from "../src/adapters/ads.ts";

describe("normalizeAdPlatform separators", () => {
  test("hyphenated and spaced spellings normalise", () => {
    expect(normalizeAdPlatform("meta-ads")).toBe("meta_ads");
    expect(normalizeAdPlatform("Google Ads")).toBe("google_ads");
    expect(normalizeAdPlatform("tik-tok")).toBe("tiktok_ads");
    expect(normalizeAdPlatform("reddit ads")).toBe("reddit_ads");
    expect(normalizeAdPlatform("x-ads")).toBe("x_ads");
  });
  test("canonical and unknown values are unchanged", () => {
    expect(normalizeAdPlatform(" meta_ads ")).toBe("meta_ads");
    expect(normalizeAdPlatform("snapchat")).toBeNull();
  });
});
