import { describe, expect, test } from "vitest";
import {
  emptyStateCoachingText,
  parsePhotoReadiness,
  photoReadinessFacet,
  resolveLovePhotoReadiness,
} from "../service/readiness-coaching.ts";

describe("readiness-coaching hardening", () => {
  test("does not emit fallback photo coaching when photoDiag is already ready", () => {
    const remedy = {
      stage: "readiness_coaching",
      remedyKind: "photo_readiness_coaching",
      diagnosticCodes: ["photo_readiness_not_met"],
    } as unknown as Parameters<typeof emptyStateCoachingText>[0];

    expect(
      emptyStateCoachingText(remedy, {
        ready: true,
        usablePhotoCount: 4,
        codes: [],
        scope: "agent_private",
      }),
    ).toBeNull();

    // Still falls back when no diagnostic is supplied yet
    expect(emptyStateCoachingText(remedy, null)).toContain("ADD PHOTOS");
  });

  test("guards non-finite usablePhotoCount/timestamp in photoReadinessFacet and rejects blank/hex usable tags in parsePhotoReadiness", () => {
    const adult = { age: 27, ageVerified: true };
    const facet = photoReadinessFacet(
      "m1",
      adult,
      { ready: false, usablePhotoCount: Number.NaN, codes: ["add_more_photos"], scope: "agent_private" },
      1_800_000_000_000,
    );
    expect(facet.tags).toContain("photo_readiness:usable=0");
    expect(facet.tags.some(t => t.includes("NaN"))).toBe(false);

    expect(() =>
      photoReadinessFacet(
        "m1",
        adult,
        { ready: false, usablePhotoCount: 1, codes: [], scope: "agent_private" },
        Number.NaN,
      ),
    ).toThrow(RangeError);

    expect(
      parsePhotoReadiness([
        "photo_readiness:ready=1",
        "photo_readiness:usable=3",
        "photo_readiness:usable=",
        "photo_readiness:usable=   ",
        "photo_readiness:usable=0x10",
      ]),
    ).toEqual({
      ready: true,
      usablePhotoCount: 3,
      codes: [],
      scope: "agent_private",
    });
  });

  test("resolveLovePhotoReadiness treats non-finite storedPhotoCount as zero photos instead of returning null", () => {
    const diag = resolveLovePhotoReadiness({
      age: 28,
      ageVerified: true,
      storedPhotoCount: Number.NaN,
    });
    expect(diag).toMatchObject({ ready: false, usablePhotoCount: 0 });
  });
});
