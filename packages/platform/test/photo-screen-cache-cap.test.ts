import { describe, expect, test } from "vitest";
import { resolvePhotoScreenCacheMax } from "../src/photo-screen.ts";

describe("resolvePhotoScreenCacheMax upper bound", () => {
  test("huge finite capacities clamp to the bounded default", () => {
    expect(resolvePhotoScreenCacheMax(1_000_000_000)).toBe(1024);
    expect(resolvePhotoScreenCacheMax(1025)).toBe(1024);
    expect(resolvePhotoScreenCacheMax(Number.MAX_SAFE_INTEGER)).toBe(1024);
  });
  test("ordinary capacities are unchanged", () => {
    expect(resolvePhotoScreenCacheMax(1024)).toBe(1024);
    expect(resolvePhotoScreenCacheMax(12)).toBe(12);
    expect(resolvePhotoScreenCacheMax(2.9)).toBe(2);
    expect(resolvePhotoScreenCacheMax(0)).toBe(0);
    expect(resolvePhotoScreenCacheMax(Number.NaN)).toBe(1024);
  });
});
