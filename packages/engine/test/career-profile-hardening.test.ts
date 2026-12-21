import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { CAREER_ENGINE_CONFIG, careerPack } from "../src/packs/career/index.ts";
import { candidateOf, historyOf, jobOf, profileOf, workModeAllows } from "../src/packs/career/profile.ts";
import { T } from "../src/packs/career/schema.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 11, 12, 12);

describe("career profile canonicalization, finite tag parsing, and own workMode lookups", () => {
  it("resolves aliases in profileOf, historyOf, and workModeAllows and ignores prototype workMode keys", () => {
    const input = {
      ...emptyInput(NOW),
      members: [
        baseMember("cand1", { homeCity: "sf", apps: ["career"] }),
        baseMember("job1", { homeCity: "sf", apps: ["career"] }),
      ],
      facets: [
        facet("cand1", 1, "fact", "c", [`${T.entity}candidate`, `${T.seniority}abc`, `${T.floor}NaN`, `${T.skill}sql:bad`, `${T.skill}ts:4`], "matchable"),
        facet("job1", 1, "fact", "j", [`${T.entity}job`, `${T.openings}Infinity`, `${T.must}sql:notanum`, `${T.urgency}-2`], "matchable"),
      ],
      interactions: [
        {
          id: "i1",
          kind: "intro" as const,
          participants: ["cand1-alias", "job1-alias"],
          category: "professional" as const,
          outcome: "pending" as const,
          acceptedBy: ["cand1-alias"],
          at: NOW - 1000,
        },
      ],
      idAliases: { "cand1-alias": "cand1", "job1-alias": "job1" },
      workModesByMember: {
        cand1: { cofounderOpen: false, jobsSeeking: true, jobsOffering: true, gigsSeeking: true, gigsOffering: true },
      },
    };

    const w = new World(input, resolveConfig(CAREER_ENGINE_CONFIG), localEmbed, careerPack);

    const cand = candidateOf(w, "cand1-alias");
    expect(cand).not.toBeNull();
    expect(profileOf(w, "cand1-alias")).toBe(cand);
    expect(cand?.seniority).toBeUndefined();
    expect(cand?.floor).toBeUndefined();
    expect(cand?.skills.has("sql")).toBe(false);
    expect(cand?.skills.get("ts")?.level).toBe(4);

    const job = jobOf(w, "job1-alias");
    expect(job).not.toBeNull();
    expect(job?.openings).toBe(0);
    expect(job?.must).toEqual([]);
    expect(job?.urgency).toBe(1);

    expect(historyOf(w, "job1-alias")).toEqual({ inFlight: 1, pendingReview: 1, answered: 0 });
    expect(workModeAllows(w, "cand1-alias", "cofounderOpen")).toBe(false);
    expect(workModeAllows(w, "constructor", "cofounderOpen")).toBe(true);
  });
});
