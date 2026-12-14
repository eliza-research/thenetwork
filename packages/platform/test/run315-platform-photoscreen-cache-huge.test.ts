import { describe, expect, test } from "vitest";
import { resolvePhotoScreenCacheMax } from "../src/photo-screen.ts";

describe("platform-photoscreen-cache-huge", () => {
  test("platform-photoscreen-cache-huge", () => {
    expect(resolvePhotoScreenCacheMax(1e9)).toBeLessThanOrEqual(16384);
    expect(resolvePhotoScreenCacheMax(10)).toBe(10);
  });
});
