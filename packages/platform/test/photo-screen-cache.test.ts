import { describe, expect, test } from "vitest";
import { resolvePhotoScreenCacheMax } from "../src/photo-screen.ts";

describe("resolvePhotoScreenCacheMax", () => {
  test("non-finite capacities fall back to the bounded default", () => {
    expect(resolvePhotoScreenCacheMax(Number.NaN)).toBe(1024);
    expect(resolvePhotoScreenCacheMax(Number.POSITIVE_INFINITY)).toBe(1024);
    expect(resolvePhotoScreenCacheMax(undefined)).toBe(1024);
  });
  test("fractions floor and negatives clamp to cache-off", () => {
    expect(resolvePhotoScreenCacheMax(2.9)).toBe(2);
    expect(resolvePhotoScreenCacheMax(-5)).toBe(0);
    expect(resolvePhotoScreenCacheMax(0)).toBe(0);
  });
});
