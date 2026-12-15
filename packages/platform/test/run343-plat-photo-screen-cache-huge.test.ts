import { describe, expect, test } from "vitest";
import { resolvePhotoScreenCacheMax } from "../src/photo-screen.ts";

describe("plat-photo-screen-cache-huge", () => {
  test("plat-photo-screen-cache-huge", () => {
    expect(resolvePhotoScreenCacheMax(1000000000)).toBe(1024);
    expect(resolvePhotoScreenCacheMax(10)).toBe(10);
    expect(resolvePhotoScreenCacheMax(Number.NaN)).toBe(1024);
    expect(resolvePhotoScreenCacheMax(0)).toBe(0);
  });
});
