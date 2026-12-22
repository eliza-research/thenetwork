import { describe, expect, test } from "vitest";
import { DAY, type Facet } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { buildDeepMessages, evaluateDeepNuance } from "../src/judgeDeep.ts";
import { evaluateScreenNuance, prepareScreen, screenSnapshot } from "../src/judgeScreen.ts";
import { evaluateCandidateNuance, NUANCE_FACET_TAG, parseNuanceFacet } from "../src/nuance.ts";
import { scoreCandidate } from "../src/scoring.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import type { Candidate } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 9, 10, 18);

function makePairCandidate(a: string, b: string, objective = "Movie night"): Candidate {
  return {
    key: `${a}-${b}`,
    kind: "intro",
    generator: "intent_to_capability",
    category: "hobby",
    participants: [a, b],
    roles: { [a]: "peer", [b]: "peer" },
    format: "one_to_one",
    objective,
    city: "sf",
    channels: new Set(["intent"]),
    evidence: {},
    fit: 0.85,
    benefit: { [a]: 0.8, [b]: 0.8 },
    warm: 0,
    alternates: [],
    exploration: false,
    safetyClass: "low",
    timeSensitive: false,
    riskText: objective.toLowerCase(),
    lane: "Friend",
  };
}

describe("engine nuance scoring, screen/deep judge advisories, and legacy byte-identity", () => {
  test("worlds without nuance facets produce zero deltas and omit nuance_compatibility in screen & deep contexts", () => {
    const input = emptyInput(NOW);
    input.members.push(baseMember("ada"), baseMember("grace"));
    input.presence.push(
      { memberId: "ada", city: "sf", type: "home", areas: ["Mission District"] },
      { memberId: "grace", city: "sf", type: "home", areas: ["Mission District"] },
    );
    input.facets.push(
      facet("ada", 0, "interest", "Indie films", ["film"]),
      facet("grace", 0, "interest", "Indie films", ["film"]),
    );

    const w = new World(input, resolveConfig({}), localEmbed);
    const cand = makePairCandidate("ada", "grace");

    const ev = evaluateCandidateNuance(w, cand);
    expect(ev).toEqual({
      activeNoteCount: 0,
      clashes: [],
      alignments: [],
      fitDelta: 0,
      mutualBenefitDelta: 0,
      socialRiskDelta: 0,
      hasHardClash: false,
    });

    const screenReq = prepareScreen(w, cand, 1200, screenSnapshot(w));
    expect(screenReq.messages[1]!.content).not.toContain("nuance_compatibility");

    const deepRes = buildDeepMessages(w, cand);
    expect(deepRes.context.nuance_compatibility).toBeUndefined();
    expect(deepRes.messages[1]!.content).not.toContain("nuance_compatibility");
  });

  test("expired nuance facets are ignored and alias canonicalization resolves member nuance notes cleanly", () => {
    const input = emptyInput(NOW);
    input.members.push(baseMember("ada"), baseMember("bob"), baseMember("carol"));
    input.idAliases = { "ada-legacy": "ada" };
    input.presence.push(
      { memberId: "ada", city: "sf", type: "home", areas: ["Mission District"] },
      { memberId: "bob", city: "sf", type: "home", areas: ["Mission District"] },
      { memberId: "carol", city: "sf", type: "home", areas: ["Mission District"] },
    );
    const activeNuance: Facet = {
      id: "ada:nuance:pet_peeve_avoid_popcorn_before_movie",
      memberId: "ada-legacy",
      kind: "preference",
      value: "Dislikes when someone eats popcorn before the movie",
      tags: [NUANCE_FACET_TAG, "nuance:cat:pet_peeve", "nuance:pol:avoid", "nuance:sev:hard_clash", "nuance:key:pet_peeve_avoid_popcorn_before_movie", "nuance:avoid:eat_popcorn_before_movie"],
      scope: "matchable",
      provenance: "said",
      confidence: 0.92,
      validFrom: NOW - DAY,
    };
    const expiredNuance: Facet = {
      ...activeNuance,
      id: "ada:nuance:expired",
      value: "Dislikes loud bars",
      tags: [NUANCE_FACET_TAG, "nuance:cat:venue_vibe", "nuance:pol:avoid", "nuance:sev:strong", "nuance:key:expired", "nuance:flag:avoid_bars"],
      validTo: NOW - 1000,
    };
    const bobHabit: Facet = {
      id: "bob:habit:popcorn",
      memberId: "bob",
      kind: "trait",
      value: "Loves eating popcorn during the trailers before every movie",
      tags: ["film"],
      scope: "matchable",
      provenance: "said",
      confidence: 0.9,
    };
    input.facets.push(
      facet("ada", 0, "interest", "Film", ["film"]),
      facet("bob", 0, "interest", "Film", ["film"]),
      facet("carol", 0, "interest", "Film", ["film"]),
      activeNuance,
      expiredNuance,
      bobHabit,
    );

    expect(parseNuanceFacet(activeNuance)?.severity).toBe("hard_clash");
    const w = new World(input, resolveConfig({}), localEmbed);

    const candBob = makePairCandidate("ada", "bob", "Indie movie night");
    const candCarol = makePairCandidate("ada", "carol", "Indie movie night");

    expect(evaluateScreenNuance(w, candBob).hasHardClash).toBe(true);
    expect(evaluateDeepNuance(w, candBob).hasHardClash).toBe(true);
    expect(evaluateScreenNuance(w, candCarol).clashes).toHaveLength(0);

    // Expired loud-bar nuance must NOT fire on a bar objective.
    const candBar = makePairCandidate("ada", "carol", "Cocktail bar hangout");
    expect(evaluateCandidateNuance(w, candBar).clashes).toHaveLength(0);

    const scoreBob = scoreCandidate(w, candBob);
    const scoreCarol = scoreCandidate(w, candCarol);
    expect(scoreCarol.score).toBeGreaterThan(scoreBob.score);
    expect(scoreBob.components.socialRisk).toBeGreaterThan(scoreCarol.components.socialRisk);
  });
});
