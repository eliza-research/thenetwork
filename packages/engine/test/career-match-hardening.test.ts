import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { CAREER_ENGINE_CONFIG, careerPack } from "../src/packs/career/index.ts";
import { CAREER_ALLOWED_CAPITAL_DIMS, careerVectors, mustChecks } from "../src/packs/career/match.ts";
import { careerTestWorld } from "../src/packs/career/testkit.ts";
import type { CandidateProfile, JobProfile } from "../src/packs/career/profile.ts";
import type { MatchEntity, MatchProfile } from "../src/match/profile.ts";
import { World } from "../src/world.ts";

describe("careerVectors and mustChecks hardening", () => {
  it("handles non-finite skill levels and requirements safely in mustChecks", () => {
    const c = {
      skills: new Map([
        ["ts", { level: Number.NaN, evidence: "verified" as const }],
        ["go", { level: 3, evidence: "claimed" as const }],
      ]),
    } as unknown as CandidateProfile;
    const j = {
      must: [
        { skill: "ts", min: 2 },
        { skill: "go", min: Number.NaN },
      ],
    } as unknown as JobProfile;
    expect(mustChecks(c, j)).toEqual([
      { skill: "ts", status: "missing" },
      { skill: "go", status: "missing" },
    ]);
  });

  it("handles unknown entities, prototype entityTags keys, and self-pairs without crashing or NaN", () => {
    const w = new World(careerTestWorld({ jobs: 2, candidates: 4 }), resolveConfig(CAREER_ENGINE_CONFIG), localEmbed, careerPack);
    const ghost: MatchEntity = {
      id: "constructor",
      memberId: "constructor",
      lane: "Hire",
      side: "Seeking",
      market: "sf",
      capacity: 1,
    };
    expect(careerVectors.tags(w, ghost)).toEqual({ offers: [], seeks: [], interests: [] });
    const st = careerVectors.standing(w, ghost);
    expect(Number.isFinite(st.standing)).toBe(true);
    expect(st.evidenceIds).toEqual([]);

    const profile = {
      ...ghost,
      ordinal: 0,
      offers: [],
      seeks: [],
      interests: [],
      standing: 0,
      uncertainty: 0,
    } as unknown as MatchProfile;
    expect(careerVectors.packValue!(w, profile, profile)).toBe(0);
    expect(careerVectors.packBound!(w, profile, profile)).toBe(0);
    expect(Object.isFrozen(CAREER_ALLOWED_CAPITAL_DIMS)).toBe(true);
    expect(Object.isFrozen(careerVectors)).toBe(true);
  });
});
