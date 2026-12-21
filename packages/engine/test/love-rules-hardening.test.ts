import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { LOVE_DEFAULT_OPTIONS } from "../src/packs/love/options.ts";
import { ageRangeOf, LOVE_CANDIDATE_PRE_RULES, loveMemberRules, lovePairRules } from "../src/packs/love/rules.ts";
import type { LoveProfile } from "../src/packs/love/profile.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 11, 12, 12);

describe("love rules canonicalization, null-safety, finite bounds, and immutability", () => {
  it("fails closed on missing members and alias self-pairs in loveMemberRules, lovePairRules, and LOVE_CANDIDATE_PRE_RULES", () => {
    const input = {
      ...emptyInput(NOW),
      members: [baseMember("a", { homeCity: "sf", apps: ["love"], prefs: { categoriesOptIn: ["romance"], romanceOptIn: true, formats: ["one_to_one"], quietHours: [22, 8], maxTravelMinutes: 30, onlyWhenAsked: false } })],
      idAliases: { "a-alias": "a" },
    };
    const w = new World(input, resolveConfig({}), localEmbed);
    const mi = w.get("a")!;
    const cand = { category: "romance", lane: "Love", participants: ["a", "a-alias"] } as never;

    const mRules = loveMemberRules(LOVE_DEFAULT_OPTIONS);
    for (const rule of mRules) {
      if (["review_hold", "needs_answer", "basics_pending", "recently_matched"].includes(rule.id)) {
        expect(rule.check(w, "missing-member", mi, cand)).toBe("unknown_member");
      }
    }

    const pRules = lovePairRules(LOVE_DEFAULT_OPTIONS);
    for (const rule of pRules) {
      expect(rule.check(w, "a", "a-alias", "romance", mi, mi)).toBe("self_pair");
      if (rule.id !== "already_introduced") {
        expect(rule.check(w, "a", "missing", "romance", mi, undefined as never)).toBe("unknown_member");
      }
    }

    expect(Object.isFrozen(LOVE_CANDIDATE_PRE_RULES)).toBe(true);
    expect(Object.isFrozen(LOVE_CANDIDATE_PRE_RULES[0])).toBe(true);
    expect(LOVE_CANDIDATE_PRE_RULES[0]!.check(w, cand)).toBe("not_one_to_one");
  });

  it("returns undefined from ageRangeOf when age, ageRange, or spread is non-finite or reversed", () => {
    const baseProfile = { age: 28, silentAsks: [] } as unknown as LoveProfile;
    expect(ageRangeOf({ ...baseProfile, ageRange: [35, 25] }, LOVE_DEFAULT_OPTIONS)).toBeUndefined();
    expect(ageRangeOf({ ...baseProfile, ageRange: [Number.NaN, 35] }, LOVE_DEFAULT_OPTIONS)).toBeUndefined();
    expect(ageRangeOf({ ...baseProfile, age: Number.NaN }, { ...LOVE_DEFAULT_OPTIONS, asks: false })).toBeUndefined();
    expect(
      ageRangeOf(baseProfile, {
        ...LOVE_DEFAULT_OPTIONS,
        asks: false,
        unknownDefaults: { ...LOVE_DEFAULT_OPTIONS.unknownDefaults, ageSpread: Number.NaN },
      }),
    ).toBeUndefined();
  });
});
