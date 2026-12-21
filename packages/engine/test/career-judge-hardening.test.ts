import { DAY, type Facet, type Intent, type Member } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { cofounderIntentDetails, cofounderIntentObjective } from "../../core/src/generated/cofounderIntent.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { CAREER_ENGINE_CONFIG, careerPack } from "../src/packs/career/index.ts";
import { careerJudge, cofounderJudgeContext } from "../src/packs/career/judge.ts";
import type { Candidate, EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 10, 16, 16);

const adult = (id: string): Member => ({
  id, name: id, age: 28, joinedAt: NOW - 7 * DAY, state: "normal", homeCity: "nyc", unansweredProactive: 0,
  apps: ["career"], prefs: {
    categoriesOptIn: ["professional"], romanceOptIn: false, formats: ["one_to_one"],
    quietHours: [22, 8], maxTravelMinutes: 30, onlyWhenAsked: false,
  },
});

const facet = (id: string, tag: string): Facet => ({
  id: `${id}:skill:${tag}`, memberId: id, app: "career", kind: "skill", value: tag,
  tags: [tag], scope: "matchable", provenance: "said", confidence: 1, confirmedByMember: true,
});

const intent = (memberId: string): Intent => ({
  id: `${memberId}-goal`, memberId, app: "career", objective: cofounderIntentObjective, details: cofounderIntentDetails,
  category: "professional", horizonDays: 60, status: "active", createdAt: NOW - DAY,
});

describe("career judge context hardening", () => {
  test("freezes exported careerJudge and its rubric entries", () => {
    expect(Object.isFrozen(careerJudge)).toBe(true);
    expect(Object.isFrozen(careerJudge.rubric)).toBe(true);
    expect(Object.isFrozen(careerJudge.rubric.compact)).toBe(true);
    expect(Object.isFrozen(careerJudge.rubric.matchable)).toBe(true);
  });

  test("cofounderJudgeContext rejects self-pairs (direct and via alias), resolves aliases, and rejects non-2-participant lists", () => {
    const input: EngineInput = {
      now: NOW,
      members: [adult("ari"), adult("ren"), adult("kai")],
      intents: ["ari", "ren", "kai"].map(intent),
      facets: [facet("ari", "design"), facet("ren", "fundraising"), facet("kai", "engineering")],
      presence: [], edges: [], recentProposals: [], events: [],
      idAliases: { ari_old: "ari" },
    };
    const w = new World(input, resolveConfig(CAREER_ENGINE_CONFIG), localEmbed, careerPack);

    const mk = (participants: string[]): Candidate => ({
      id: "c1", kind: "intro", generator: "cofounder", category: "professional", lane: "Cofounder",
      participants, roles: {}, format: "one_to_one", objective: "cofounder",
      channels: new Set(["tag"]), evidence: {}, confidenceHint: 1, benefit: {},
    } as unknown as Candidate);

    expect(cofounderJudgeContext(w, mk(["ari", "ari"])).refs).toEqual({});
    expect(cofounderJudgeContext(w, mk(["ari", "ari_old"])).refs).toEqual({});
    expect(cofounderJudgeContext(w, mk(["ari", "ren", "kai"])).refs).toEqual({});

    const aliased = cofounderJudgeContext(w, mk(["ari_old", "ren"]));
    expect(aliased.refs).toEqual({ P1: "ari", P2: "ren" });
  });
});
