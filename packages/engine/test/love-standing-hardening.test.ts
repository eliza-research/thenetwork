import { describe, expect, test } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { World } from "../src/world.ts";
import { appearanceFacet } from "../src/packs/love/appearance.ts";
import { LOVE_DEFAULT_OPTIONS } from "../src/packs/love/options.ts";
import { loveProfiles } from "../src/packs/love/profile.ts";
import {
  LoveStandings,
  UNKNOWN_LOVE_STANDING,
  UNRATED_PREDICTIVE_LOVE_STANDING,
} from "../src/packs/love/standing.ts";

describe("LoveStandings hardening", () => {
  test("exported fallback standings are frozen against caller mutation", () => {
    expect(Object.isFrozen(UNKNOWN_LOVE_STANDING)).toBe(true);
    expect(Object.isFrozen(UNRATED_PREDICTIVE_LOVE_STANDING)).toBe(true);
    expect(() => {
      (UNKNOWN_LOVE_STANDING as { standing: number }).standing = 999;
    }).toThrow(TypeError);
    expect(() => {
      (UNRATED_PREDICTIVE_LOVE_STANDING as { uncertainty: number }).uncertainty = 0;
    }).toThrow(TypeError);
  });

  test("rejects non-finite minConfidence/overall, clamps invalid spread/photos, and copies evidenceIds", () => {
    const now = Date.UTC(2026, 11, 21, 12, 0, 0);
    const members = Array.from({ length: 40 }, (_, i) => ({
      id: `m${i}`,
      name: `Member ${i}`,
      age: 28,
      homeCity: "nyc" as const,
      area: "SoHo",
      joinedAt: now - 86_400_000,
      state: "normal" as const,
      unansweredProactive: 0,
      prefs: {
        maxTravelMinutes: 30,
        onlyWhenAsked: false,
        romanceOptIn: true,
        categoriesOptIn: ["romance" as const],
        quietHours: [23, 7] as [number, number],
        formats: ["one_to_one" as const],
      },
    }));
    const facets = members.flatMap((m, i) => [
      {
        id: `${m.id}:optin`,
        memberId: m.id,
        kind: "fact" as const,
        value: "love opt-in",
        tags: ["love:opt_in", "gender:woman", "seeking:man"],
        scope: "agent_private" as const,
        provenance: "said" as const,
        confidence: 1,
      },
      appearanceFacet(
        m.id,
        { age: 28, ageVerified: true },
        {
          face: 0.2 + (i % 5) * 0.2,
          body: 0.2 + (i % 5) * 0.2,
          overall: -0.5 + (i % 5) * 0.4,
          confidence: 0.9,
          photos: 2,
          spread: 0.1,
          model: "test-rater",
        },
        now,
      ),
    ]);
    const w = new World(
      { now, members, facets, intents: [], presence: [], edges: [], recentProposals: [], interactions: [] },
      DEFAULT_CONFIG,
      () => [1],
    );
    const profiles = loveProfiles(w.input, w.canonical);
    const baseProfile = profiles.get("m0")!;

    // Non-finite minConfidence must fail closed and never admit ratings.
    const nanMinStandings = new LoveStandings(w, {
      ...LOVE_DEFAULT_OPTIONS,
      appearance: { ...LOVE_DEFAULT_OPTIONS.appearance, minConfidence: Number.NaN },
    });
    Object.assign(nanMinStandings.validity, { predicts: true });
    expect(nanMinStandings.standing(baseProfile, "nyc")).toBe(UNRATED_PREDICTIVE_LOVE_STANDING);

    // Valid pool with mutated profile carrying non-finite spread, negative photos, and evidenceIds.
    const standings = new LoveStandings(w, LOVE_DEFAULT_OPTIONS);
    Object.assign(standings.validity, { predicts: true });
    const noisyProfile = {
      ...baseProfile,
      appearance: {
        face: 0.5,
        body: 0.5,
        overall: 0.65,
        confidence: 0.9,
        spread: Number.NaN,
        photos: -4,
        model: "test-rater",
      },
      appearanceEvidenceIds: ["ev-1", "ev-2"],
    };
    const res = standings.standing(noisyProfile, "nyc");
    expect(res).not.toBe(UNRATED_PREDICTIVE_LOVE_STANDING);
    expect(Number.isFinite(res.standing)).toBe(true);
    expect(Number.isFinite(res.uncertainty)).toBe(true);
    expect(res.evidenceIds).toEqual(["ev-1", "ev-2"]);
    (res.evidenceIds as string[])?.push("tamper");
    expect(noisyProfile.appearanceEvidenceIds).toEqual(["ev-1", "ev-2"]);

    // Non-finite overall must return UNRATED_PREDICTIVE_LOVE_STANDING rather than NaN.
    const nanOverall = standings.standing(
      { ...noisyProfile, appearance: { ...noisyProfile.appearance, overall: Number.NaN } },
      "nyc",
    );
    expect(nanOverall).toBe(UNRATED_PREDICTIVE_LOVE_STANDING);
  });
});
