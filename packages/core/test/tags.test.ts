import { describe, expect, test } from "vitest";
import {
  ALLOW_USER_STATED_CULTURAL_PREF,
  TAG_BY_ID,
  TAG_FACET_SLUGS,
  TAG_ONTOLOGY,
  TAG_RELATIONS,
  ancestorsOf,
  boundedTagDeltaPm,
  buildTagBitmasks,
  buildTagIdfTable,
  canonicalizeLegacyTag,
  canonicalizeTagInput,
  directedTagAffinityPm,
  evaluateTagHardFilters,
  extractTagsDeterministic,
  hierarchyCreditPm,
  isTagAllowedInContext,
  listTagsByFacet,
  privacyScopeForTag,
  projectLegacySlug,
  projectTagsForLane,
  tagComplementPostings,
  tagIdfPm,
  tagMasksAdmit,
  tagSubsumes,
  type StructuredTagRecord,
  type TagLaneContext,
} from "../src/tags/index.ts";

function makeTag(
  tagId: string,
  overrides: Partial<Omit<StructuredTagRecord, "tagId" | "facet">> = {},
): StructuredTagRecord {
  const node = TAG_BY_ID.get(tagId);
  if (!node) throw new Error(`missing test tag ${tagId}`);
  return {
    tagId,
    facet: node.facet,
    polarity: overrides.polarity ?? "has",
    filterMode: overrides.filterMode ?? "soft",
    privacyScope: overrides.privacyScope ?? privacyScopeForTag(tagId),
    provenance: overrides.provenance ?? "explicit_user",
    confidencePm: overrides.confidencePm ?? 1000,
    confirmedByMember: overrides.confirmedByMember ?? true,
  };
}

describe("Tag Graph ontology & relations", () => {
  test("covers all 18 facets with canonical IDs and valid DAG depth <= 3", () => {
    expect(ALLOW_USER_STATED_CULTURAL_PREF).toBe(false);
    expect(TAG_FACET_SLUGS).toHaveLength(18);
    for (const facet of TAG_FACET_SLUGS) {
      expect(listTagsByFacet(facet).length).toBeGreaterThan(0);
    }
    expect(TAG_ONTOLOGY.length).toBeGreaterThanOrEqual(180);
    for (const edge of TAG_RELATIONS) {
      expect(TAG_BY_ID.has(edge.src)).toBe(true);
      expect(TAG_BY_ID.has(edge.dst)).toBe(true);
    }
    const boulderingAnc = ancestorsOf("interest:bouldering");
    expect(boulderingAnc.map(a => a.tagId)).toEqual(["interest:climbing", "interest:outdoors"]);
    expect(boulderingAnc.every(a => a.depth <= 3)).toBe(true);
  });

  test("hierarchyCreditPm computes exact, parent, sibling, grandparent, and disjoint credit", () => {
    expect(hierarchyCreditPm("interest:bouldering", "interest:bouldering")).toBe(1000);
    expect(hierarchyCreditPm("interest:bouldering", "interest:climbing")).toBe(500);
    expect(hierarchyCreditPm("interest:bouldering", "interest:sport_climbing")).toBe(400);
    expect(hierarchyCreditPm("interest:bouldering", "interest:outdoors")).toBe(250);
    expect(hierarchyCreditPm("interest:bouldering", "music_type:jazz")).toBe(0);
    expect(tagSubsumes("interest:outdoors", "interest:bouldering")).toBe(true);
    expect(tagSubsumes("interest:bouldering", "interest:outdoors")).toBe(false);
  });

  test("enforces legal and minor firewalls across lanes", () => {
    // Protected traits strictly blocked in Work, Housing, and Exchange even with culturalOptIn
    for (const lane of ["Hire", "Gig", "Cofounder", "Housing", "Exchange"] as const) {
      expect(isTagAllowedInContext("ethnicity:south_asian", lane, "soft", "explicit_user", false, true)).toBe(false);
      expect(isTagAllowedInContext("nationality:mexican", lane, "soft", "explicit_user", false, true)).toBe(false);
    }
    // Cultural traits blocked by default in Date/Friend (ALLOW_USER_STATED_CULTURAL_PREF === false)
    expect(isTagAllowedInContext("ethnicity:south_asian", "Date", "soft", "explicit_user", false, false)).toBe(false);
    // Allowed only when explicit, adult, and culturalOptIn=true
    expect(isTagAllowedInContext("ethnicity:south_asian", "Date", "soft", "explicit_user", false, true)).toBe(true);
    expect(isTagAllowedInContext("ethnicity:south_asian", "Date", "soft", "inferred_chat", false, true)).toBe(false);
    expect(isTagAllowedInContext("ethnicity:south_asian", "Date", "soft", "explicit_user", true, true)).toBe(false);

    // Language is allowed everywhere as a skill/communication facet
    expect(isTagAllowedInContext("language:spanish", "Hire", "hard", "explicit_user", false)).toBe(true);
    expect(isTagAllowedInContext("language:spanish", "Friend", "soft", "explicit_user", true)).toBe(true);

    // Minors are strictly blocked from adult/dating/work/housing/420/substance tags
    expect(isTagAllowedInContext("dating_preference:monogamous", "Friend", "soft", "explicit_user", true)).toBe(false);
    expect(isTagAllowedInContext("lifestyle:420_friendly", "Friend", "soft", "explicit_user", true)).toBe(false);
    expect(isTagAllowedInContext("lifestyle:heavy_drinker", "Friend", "soft", "explicit_user", true)).toBe(false);
    expect(isTagAllowedInContext("gig_type:moving_help", "Gig", "soft", "explicit_user", true)).toBe(false);
    expect(isTagAllowedInContext("housing_type:sublet", "Housing", "soft", "explicit_user", true)).toBe(false);
    expect(isTagAllowedInContext("interest:bouldering", "Friend", "soft", "explicit_user", true)).toBe(true);

    // 420_friendly allowed only in adult Date or Housing, and always agent_private
    expect(isTagAllowedInContext("lifestyle:420_friendly", "Date", "soft", "explicit_user", false)).toBe(true);
    expect(isTagAllowedInContext("lifestyle:420_friendly", "Housing", "soft", "explicit_user", false)).toBe(true);
    expect(isTagAllowedInContext("lifestyle:420_friendly", "Hire", "soft", "explicit_user", false)).toBe(false);
    expect(privacyScopeForTag("lifestyle:420_friendly")).toBe("agent_private");
    expect(privacyScopeForTag("dating_preference:monogamous")).toBe("agent_private");
    expect(privacyScopeForTag("interest:bouldering")).toBe("matchable");
  });
});

describe("Canonicalization & 2-tier tag extraction", () => {
  test("maps all 6 legacy tag dialects losslessly", () => {
    expect(canonicalizeLegacyTag("bouldering")).toBe("interest:bouldering");
    expect(canonicalizeLegacyTag("lang:spanish")).toBe("language:spanish");
    expect(canonicalizeLegacyTag("lang_native:spanish")).toBe("language:spanish");
    expect(canonicalizeLegacyTag("peon:skill:software_eng")).toBe("skill:software_eng");
    expect(canonicalizeLegacyTag("interest:running")).toBe("interest:running");
    expect(canonicalizeLegacyTag("dealbreaker:smoking")).toBe("lifestyle:no_smoking");
    expect(canonicalizeLegacyTag("pet_friendly")).toBe("housing_type:pet_friendly");
    expect(canonicalizeLegacyTag("remote_only")).toBe("work_mode:remote_only");
    expect(canonicalizeLegacyTag("420 friendly")).toBe("lifestyle:420_friendly");
    expect(canonicalizeLegacyTag("non-monogamous")).toBe("dating_preference:non_monogamous");
    expect(canonicalizeLegacyTag("not_a_real_tag_xyz")).toBeNull();
    expect(canonicalizeLegacyTag("constructor")).toBeNull();
    expect(canonicalizeLegacyTag("__proto__")).toBeNull();
    expect(projectLegacySlug("interest:bouldering")).toBe("bouldering");
    expect(projectLegacySlug("lifestyle:420_friendly")).toBeNull();
    expect(canonicalizeTagInput("bouldering")).toEqual({ tagId: "interest:bouldering" });
  });

  test("extractTagsDeterministic handles negation, third-party guard, quotes, and lane firewalls", () => {
    const res = extractTagsDeterministic(
      "I love bouldering and speak Spanish. Strictly no smoking! My sister loves jazz. \"I hate dogs\"",
      { lane: "Date", isMinor: false },
    );
    const byId = new Map(res.tags.map(t => [t.tagId, t]));
    expect(byId.get("interest:bouldering")?.polarity).toBe("has");
    expect(byId.get("language:spanish")?.polarity).toBe("has");
    expect(byId.get("lifestyle:no_smoking")?.filterMode).toBe("hard");
    // Third-party clause skipped
    expect(byId.has("music_type:jazz")).toBe(false);
    // Quoted speech skipped
    expect(byId.has("pet:has_dogs")).toBe(false);
    expect(byId.has("pet:likes_dogs")).toBe(false);

    // Discriminatory request in Housing is rejected and reported in rejectedProtected
    const fha = extractTagsDeterministic(
      "Looking for a furnished sublet, only South Asian roommates",
      { lane: "Housing", isMinor: false, culturalOptIn: true },
    );
    expect(fha.tags.some(t => t.tagId === "housing_type:sublet")).toBe(true);
    expect(fha.tags.some(t => t.facet === "ethnicity")).toBe(false);
    expect(fha.rejectedProtected).toContain("ethnicity:south_asian");

    // Minor extraction rejects adult/substance tags
    const minor = extractTagsDeterministic(
      "I like ceramics, bouldering, 420 friendly, monogamous",
      { lane: "Friend", isMinor: true },
    );
    expect(minor.tags.some(t => t.tagId === "interest:bouldering")).toBe(true);
    expect(minor.tags.some(t => t.tagId === "interest:ceramics")).toBe(true);
    expect(minor.tags.some(t => t.tagId === "lifestyle:420_friendly")).toBe(false);
    expect(minor.rejectedMinor).toContain("lifestyle:420_friendly");
  });

  test("extractTagsDeterministic keeps the member's own tag before a third-party mention", () => {
    const ids = (text: string) =>
      extractTagsDeterministic(text, { lane: "Friend", isMinor: false }).tags.map(t => t.tagId);
    expect(ids("bouldering with my friend")).toContain("interest:bouldering");
    expect(ids("I go bouldering with my sister")).toContain("interest:bouldering");
    expect(ids("I go bouldering and hiking with my sister")).toEqual(["interest:bouldering", "interest:hiking"]);
    expect(ids("I speak Spanish with my friend")).toContain("language:spanish");
    const mixed = ids("I love bouldering, my friend hates chess");
    expect(mixed).toContain("interest:bouldering");
    expect(mixed).not.toContain("interest:chess");
    expect(ids("My sister loves jazz")).toEqual([]);
    expect(ids("jazz is what my sister loves")).toEqual([]);
    for (const report of [
      "She goes bouldering with my sister",
      "Alex hates dogs, my sister likes cats",
      "My cousin speaks Spanish and my friend loves jazz",
      "I heard Alex goes bouldering with my friend",
      "I hate chess, she said",
      "Only Spanish speakers, my friend said",
      "Does Alex play chess with my friend?",
      "Bouldering with my sister is what Alex likes",
    ]) expect(ids(report)).toEqual([]);
  });
});

describe("deterministic extraction dealbreaker dedupe", () => {
  test("a later dealbreaker mention upgrades an earlier soft want, in either order", () => {
    for (const text of [
      "I want monogamy. I want monogamy only",
      "I want monogamy only. I want monogamy",
      "I want monogamy. I want monogamy, it's a dealbreaker",
      "I want monogamy, it's a dealbreaker. I want monogamy",
    ]) {
      const tags = extractTagsDeterministic(text, {
        lane: "Date",
        isMinor: false,
      }).tags.filter((tag) => tag.tagId === "dating_preference:monogamous");
      expect(tags).toMatchObject([{ polarity: "wants", filterMode: "hard" }]);
    }
  });

  test("at capacity the hard mention supplies the evidence for the retained tag", () => {
    for (const text of ["I want wine. I want natural wine only", "I want natural wine only. I want wine"]) {
      const { tags } = extractTagsDeterministic(text, { lane: "Date", isMinor: false, maxTags: 1 });
      expect(tags).toMatchObject([{ tagId: "interest:wine", polarity: "wants", filterMode: "hard", confidencePm: 930 }]);
    }
  });

  test("a negated or quoted dealbreaker cannot strengthen a soft want", () => {
    for (const suffix of [" - not a dealbreaker", " isn't a deal breaker", ", it's not a dealbreaker", ', "it’s a dealbreaker"']) {
      const { tags } = extractTagsDeterministic("I want monogamy. I want monogamy" + suffix, { lane: "Date", isMinor: false });
      expect(tags).toMatchObject([{ tagId: "dating_preference:monogamous", polarity: "wants", filterMode: "soft" }]);
    }
  });

  test("a direct confirmation applies only to the immediately preceding preference", () => {
    const { tags } = extractTagsDeterministic("I want monogamy, I want wine, it’s a dealbreaker, love ceramics", {
      lane: "Date",
      isMinor: false,
    });
    expect(tags).toMatchObject([
      { tagId: "dating_preference:monogamous", filterMode: "soft" },
      { tagId: "interest:wine", filterMode: "hard" },
      { tagId: "interest:ceramics", filterMode: "soft" },
    ]);
  });
});

describe("Bitmasks, hard filters, FHA exemption & Zero-Tag-Invariant affinity", () => {
  test("buildTagBitmasks returns fixed-length 2-word masks and is a sound superset of evaluateTagHardFilters", () => {
    const scenarios: { lane: TagLaneContext; a: StructuredTagRecord[]; b: StructuredTagRecord[] }[] = [
      { lane: "Date", a: [makeTag("dating_preference:monogamous")], b: [makeTag("dating_preference:polyamorous")] },
      { lane: "Date", a: [makeTag("lifestyle:smokes")], b: [makeTag("lifestyle:no_smoking", { filterMode: "hard" })] },
      { lane: "Date", a: [makeTag("lifestyle:420_friendly")], b: [makeTag("lifestyle:no_420", { filterMode: "hard" })] },
      { lane: "Hire", a: [makeTag("work_mode:remote_only")], b: [makeTag("work_mode:in_person_only")] },
      { lane: "Housing", a: [makeTag("pet:no_pets", { filterMode: "hard" })], b: [makeTag("pet:has_dogs"), makeTag("pet:service_animal")] },
      { lane: "Housing", a: [makeTag("pet:no_pets", { filterMode: "hard" })], b: [makeTag("pet:has_dogs")] },
      { lane: "Friend", a: [makeTag("interest:bouldering")], b: [] },
      { lane: "Date", a: [makeTag("lifestyle:smokes"), makeTag("dating_preference:monogamous")], b: [makeTag("lifestyle:no_smoking", { filterMode: "hard" })] },
    ];

    for (const sc of scenarios) {
      const mA = buildTagBitmasks(sc.a, sc.lane);
      const mB = buildTagBitmasks(sc.b, sc.lane);
      expect(mA).toHaveLength(2);
      expect(mB).toHaveLength(2);
      const maskOk = tagMasksAdmit(mA, mB);
      const exactReject = evaluateTagHardFilters(sc.a, sc.b, sc.lane);
      // Soundness: if bitmask rejects, exact filter MUST also reject
      if (!maskOk) expect(exactReject).not.toBeNull();
    }

    // Specific assertions: monogamous vs polyamorous rejected in O(1) mask and exact filter
    expect(tagMasksAdmit(
      buildTagBitmasks([makeTag("dating_preference:monogamous")], "Date"),
      buildTagBitmasks([makeTag("dating_preference:polyamorous")], "Date"),
    )).toBe(false);
    expect(evaluateTagHardFilters(
      [makeTag("dating_preference:monogamous")],
      [makeTag("dating_preference:polyamorous")],
      "Date",
    )).toBe("tag_hard_conflict");

    // FHA service animal exemption: pet:no_pets MUST NOT reject pet:has_dogs + pet:service_animal
    const landlord = [makeTag("pet:no_pets", { filterMode: "hard" })];
    const tenantWithServiceDog = [makeTag("pet:has_dogs"), makeTag("pet:service_animal")];
    expect(tagMasksAdmit(buildTagBitmasks(landlord, "Housing"), buildTagBitmasks(tenantWithServiceDog, "Housing"))).toBe(true);
    expect(evaluateTagHardFilters(landlord, tenantWithServiceDog, "Housing")).toBeNull();

    // Non-service dog IS rejected by pet:no_pets
    const tenantWithPetDog = [makeTag("pet:has_dogs")];
    expect(evaluateTagHardFilters(landlord, tenantWithPetDog, "Housing")).toBe("tag_hard_conflict");
  });

  test("general pet allergy hard-conflicts with cat and dog owners", () => {
    const allergic = [makeTag("pet:pet_allergy", { polarity: "avoids", filterMode: "hard" })];
    for (const ownerTag of ["pet:has_cats", "pet:has_dogs"]) {
      const owner = [makeTag(ownerTag)];
      expect(evaluateTagHardFilters(allergic, owner, "Friend")).toBe("tag_hard_conflict");
      expect(evaluateTagHardFilters(owner, allergic, "Friend")).toBe("tag_hard_conflict");
      if (!tagMasksAdmit(buildTagBitmasks(allergic, "Friend"), buildTagBitmasks(owner, "Friend"))) {
        expect(evaluateTagHardFilters(allergic, owner, "Friend")).not.toBeNull();
      }
    }
    const catAllergic = [makeTag("pet:cat_allergy", { polarity: "avoids", filterMode: "hard" })];
    expect(evaluateTagHardFilters(catAllergic, [makeTag("pet:has_dogs")], "Friend")).toBeNull();
    const dogAllergic = [makeTag("pet:dog_allergy", { polarity: "avoids", filterMode: "hard" })];
    expect(evaluateTagHardFilters(dogAllergic, [makeTag("pet:has_cats")], "Friend")).toBeNull();

    const context = { lane: "Friend", isMinor: false } as const;
    const affirmative = extractTagsDeterministic("I am allergic to pets", context).tags;
    const owner = extractTagsDeterministic("I have a cat", context).tags;
    expect(affirmative.map(tag => tag.tagId)).toContain("pet:pet_allergy");
    expect(evaluateTagHardFilters(affirmative, owner, "Friend")).toBe("tag_hard_conflict");
  });

  test.each(["I am not allergic to pets", "I AM NOT ALLERGIC TO PETS"])(
    "does not reject a cat owner when the member says %s",
    (statement) => {
      const context = { lane: "Friend", isMinor: false } as const;
      const member = extractTagsDeterministic(statement, context).tags;
      const owner = extractTagsDeterministic("I have a cat", context).tags;
      expect(member.map(tag => tag.tagId)).not.toContain("pet:pet_allergy");
      expect(owner.map(tag => tag.tagId)).toContain("pet:has_cats");
      expect(evaluateTagHardFilters(member, owner, "Friend")).toBeNull();
    },
  );

  test("Zero-Tag Invariance, IDF weighting, hierarchy credit, complement boost, and soft-conflict floor", () => {
    const idf = buildTagIdfTable(
      [
        [makeTag("interest:bouldering"), makeTag("interest:coffee")],
        [makeTag("interest:sport_climbing"), makeTag("interest:coffee")],
      ],
      "Friend",
    );
    expect(tagIdfPm(1, 100)).toBeGreaterThanOrEqual(200);
    expect(tagIdfPm(1, 100)).toBeLessThanOrEqual(1000);

    // Zero-Tag Invariance: empty on either side => scorePm === 0, hasStructured === false
    const emptyRes = directedTagAffinityPm([makeTag("interest:bouldering")], [], idf, "Friend");
    expect(emptyRes).toEqual({ scorePm: 0, hasStructured: false, matchedTags: [] });
    expect(boundedTagDeltaPm(emptyRes, "Friend")).toBe(0);

    // Hierarchy partial credit (bouldering vs sport_climbing -> sibling 400pm)
    const siblingRes = directedTagAffinityPm(
      [makeTag("interest:bouldering")],
      [makeTag("interest:sport_climbing")],
      idf,
      "Friend",
    );
    expect(siblingRes.hasStructured).toBe(true);
    expect(siblingRes.scorePm).toBe(400);
    expect(boundedTagDeltaPm(siblingRes, "Friend")).toBeLessThanOrEqual(120);
    expect(boundedTagDeltaPm(siblingRes, "Date")).toBeLessThanOrEqual(80);

    // Complementary match boost (technical_cofounder <-> gtm_cofounder)
    const cofA = [makeTag("job_type:technical_cofounder", { polarity: "offers" })];
    const cofB = [makeTag("job_type:gtm_cofounder", { polarity: "offers" })];
    const cofRes = directedTagAffinityPm(cofA, cofB, idf, "Cofounder");
    expect(cofRes.scorePm).toBeGreaterThanOrEqual(900);
    // Complement credit needs a supplier: two seekers are not a complementary pair
    const seekRes = directedTagAffinityPm(
      [makeTag("job_type:technical_cofounder", { polarity: "seeks" })],
      [makeTag("job_type:gtm_cofounder", { polarity: "seeks" })],
      idf,
      "Cofounder",
    );
    expect(seekRes.scorePm).toBe(0);
    const wantDogRes = directedTagAffinityPm(
      [makeTag("pet:has_dogs", { polarity: "wants" })],
      [makeTag("pet:likes_dogs", { polarity: "wants" })],
      idf,
      "Friend",
    );
    expect(wantDogRes.scorePm).toBe(0);
    const cofPostA = tagComplementPostings(cofA, "Cofounder");
    const cofPostB = tagComplementPostings(cofB, "Cofounder");
    expect(cofPostA.offers).toContain("comp:direct:job_type:technical_cofounder");
    expect(cofPostA.offers).toContain("comp:job_type:gtm_cofounder<>job_type:technical_cofounder");
    expect(cofPostB.seeks).toContain("comp:job_type:gtm_cofounder<>job_type:technical_cofounder");

    // Soft-conflict attenuation with floor 500pm (same tag denominator, with vs without soft conflict)
    const early = [makeTag("interest:bouldering"), makeTag("lifestyle:early_bird")];
    const neutral = [makeTag("interest:bouldering"), makeTag("lifestyle:vegetarian")];
    const night = [makeTag("interest:bouldering"), makeTag("lifestyle:night_owl")];
    const noSoftConflict = directedTagAffinityPm(early, neutral, idf, "Housing");
    const withSoftConflict = directedTagAffinityPm(early, night, idf, "Housing");
    expect(withSoftConflict.scorePm).toBe(Math.floor((noSoftConflict.scorePm * 850) / 1000));
    expect(withSoftConflict.scorePm).toBeGreaterThanOrEqual(Math.floor((noSoftConflict.scorePm * 500) / 1000));

    // Stacked soft conflicts never attenuate below the 500pm floor
    const stackedA = [makeTag("interest:bouldering"), makeTag("lifestyle:early_bird"), makeTag("housing_type:furnished")];
    const stackedNeutral = [makeTag("interest:bouldering"), makeTag("lifestyle:vegetarian"), makeTag("housing_type:studio")];
    const stackedB = [makeTag("interest:bouldering"), makeTag("lifestyle:night_owl"), makeTag("housing_type:unfurnished")];
    const baseStacked = directedTagAffinityPm(stackedA, stackedNeutral, idf, "Housing");
    const multiConflict = directedTagAffinityPm(stackedA, stackedB, idf, "Housing");
    expect(multiConflict.scorePm).toBeGreaterThanOrEqual(Math.floor((baseStacked.scorePm * 500) / 1000));

    // Lane firewall strips disallowed tags before scoring
    const workProtected = projectTagsForLane([makeTag("ethnicity:south_asian")], "Hire", false, true);
    expect(workProtected).toEqual([]);
  });

  test("negating a self-avoidance tag does not invert into a hard rejection, and mid-clause quotes are skipped", () => {
    const notAllergic = extractTagsDeterministic("I'm not allergic to cats", { lane: "Date", isMinor: false });
    expect(notAllergic.tags.map(t => t.tagId)).not.toContain("pet:cat_allergy");

    const notNonSmoker = extractTagsDeterministic("I am not a non smoker", { lane: "Date", isMinor: false });
    expect(notNonSmoker.tags.map(t => t.tagId)).not.toContain("lifestyle:no_smoking");

    const quotedRule = extractTagsDeterministic('The host said "no pets" on the flyer', { lane: "Housing", isMinor: false });
    expect(quotedRule.tags.map(t => t.tagId)).not.toContain("pet:no_pets");

    const genuineAllergy = extractTagsDeterministic("I am allergic to cats", { lane: "Date", isMinor: false });
    expect(genuineAllergy.tags.map(t => t.tagId)).toContain("pet:cat_allergy");
  });

  test("negation and hard-filter words do not leak across a comma into the next item", () => {
    const wine = extractTagsDeterministic("no smoking, love wine", { lane: "Date", isMinor: false });
    const wineById = new Map(wine.tags.map(t => [t.tagId, t]));
    expect(wineById.get("lifestyle:no_smoking")?.polarity).toBe("avoids");
    expect(wineById.get("interest:wine")?.polarity).toBe("has");
    expect(wineById.get("interest:wine")?.filterMode).toBe("soft");

    const kids = extractTagsDeterministic("not child free, want kids", { lane: "Date", isMinor: false });
    const kidsById = new Map(kids.tags.map(t => [t.tagId, t]));
    expect(kidsById.get("dating_preference:wants_kids")?.polarity).not.toBe("avoids");

    const cats = extractTagsDeterministic("I hate dogs, love cats", { lane: "Date", isMinor: false });
    const catsById = new Map(cats.tags.map(t => [t.tagId, t]));
    expect(catsById.get("pet:likes_cats")?.polarity).not.toBe("avoids");

    const strict = extractTagsDeterministic("strictly no smoking, love wine", { lane: "Date", isMinor: false });
    const strictById = new Map(strict.tags.map(t => [t.tagId, t]));
    expect(strictById.get("lifestyle:no_smoking")?.filterMode).toBe("hard");
    expect(strictById.get("interest:wine")?.filterMode).toBe("soft");

    const housing = extractTagsDeterministic("looking for a sublet, furnished", { lane: "Housing", isMinor: false });
    const housingById = new Map(housing.tags.map(t => [t.tagId, t]));
    expect(housingById.get("housing_type:furnished")?.polarity).toBe("seeks");
  });

  test("negation and hard-filter cues survive homoglyph, leet, and spaced-letter spelling", () => {
    const ctx = { lane: "Date", isMinor: false } as const;
    const byId = (text: string) => new Map(extractTagsDeterministic(text, ctx).tags.map(t => [t.tagId, t]));

    // Negated self-avoidance: an obfuscated "not" must not invert into a hard allergy rejection.
    for (const text of ["I'm n\u043et allergic to cats", "I'm n0t allergic to cats", "I'm n o t allergic to cats"]) {
      expect(byId(text).has("pet:cat_allergy")).toBe(false);
    }
    expect(byId("I am allergic to cats").get("pet:cat_allergy")?.filterMode).toBe("hard");

    // Negation polarity: obfuscated "never"/"no" still avoids, hard.
    for (const text of ["n\u0435ver wine", "n3ver wine", "n e v e r wine", "n\u043e wine", "n0 wine", "n o wine"]) {
      expect(byId(text).get("interest:wine")?.polarity).toBe("avoids");
      expect(byId(text).get("interest:wine")?.filterMode).toBe("hard");
    }

    // Hard-filter cue in the clause and after the tag.
    for (const text of [
      "d\u0435albreaker: monogamy",
      "d3albreaker: monogamy",
      "d e a l b r e a k e r: monogamy",
      "monogamy, it's a d\u0435albreaker",
      "monogamy, it's a \uFF44\uFF45\uFF41\uFF4C\uFF42\uFF52\uFF45\uFF41\uFF4B\uFF45\uFF52",
      "str\u0456ctly wine",
    ]) {
      const tag = [...byId(text).values()][0];
      expect(tag?.filterMode).toBe("hard");
    }

    // A negated dealbreaker stays soft however the negation is spelled.
    expect(byId("monogamy is n\u043et a dealbreaker").get("dating_preference:monogamous")?.filterMode).toBe("soft");
    expect(byId("monogamy is not a dealbreaker").get("dating_preference:monogamous")?.filterMode).toBe("soft");
    // The spaced-letter collapse must not swallow the standalone "a"/"i" after the
    // cue: "n o t a dealbreaker" is "not a dealbreaker", not "nota dealbreaker".
    for (const text of [
      "monogamy is n o t a dealbreaker",
      "monogamy is n e v e r a dealbreaker",
      "monogamy is n o a dealbreaker",
    ]) {
      expect(byId(text).get("dating_preference:monogamous")?.filterMode).toBe("soft");
    }
    expect(byId("n e v e r i drink wine").get("interest:wine")?.polarity).toBe("avoids");
    expect(byId("n e v e r i drink wine").get("interest:wine")?.filterMode).toBe("hard");
    // Genuine hard mentions beside the bounded run stay hard.
    expect(byId("monogamy is a dealbreaker").get("dating_preference:monogamous")?.filterMode).toBe("hard");
    expect(byId("monogamy i s a dealbreaker").get("dating_preference:monogamous")?.filterMode).toBe("hard");
    expect(byId("monogamy dealbreaker not a dealbreaker").get("dating_preference:monogamous")?.filterMode).toBe("hard");
    expect(byId("strictly monogamy is n o t a dealbreaker").get("dating_preference:monogamous")?.filterMode).toBe("hard");

    // Benign controls stay soft/has and do not leak across a comma.
    expect(byId("love wine").get("interest:wine")?.polarity).toBe("has");
    expect(byId("love wine").get("interest:wine")?.filterMode).toBe("soft");
    const mixed = byId("n\u043e smoking, love wine");
    expect(mixed.get("interest:wine")?.polarity).toBe("has");
    expect(mixed.get("interest:wine")?.filterMode).toBe("soft");
  });
});
