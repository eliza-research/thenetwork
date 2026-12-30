import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { CAREER_ENGINE_CONFIG, careerPack } from "../src/packs/career/index.ts";
import {
  careerCofounderFactsOf,
  careerCofounderGenerator,
  careerCofounderMarkets,
  careerCofounderMembership,
  careerCofounderPair,
  careerCofounderTags,
  cofounderBasePackValue,
  cofounderPackValue,
  cofounderStructuredTagsFor,
} from "../src/packs/career/cofounder.ts";
import { careerMarkets } from "../src/packs/career/rules.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import type { MatchProfile } from "../src/match/profile.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 11, 12, 12);

describe("career cofounder hardening", () => {
  it("uses own-property table lookups for cofounder facts and rejects prototype tag values", () => {
    const input = {
      ...emptyInput(NOW),
      members: [baseMember("a", { homeCity: "sf", apps: ["career"] })],
      facets: [
        {
          ...facet("a", 1, "interest", "proto", [
            "cofounder:role:constructor",
            "cofounder:commitment:toString",
            "cofounder:idea:valueOf",
            "cofounder:stage:hasOwnProperty",
            "cofounder:risk:constructor",
          ]),
          app: "career" as const,
        },
      ],
      idAliases: { "a-alias": "a" },
    };
    const w = new World(input, resolveConfig(CAREER_ENGINE_CONFIG), localEmbed, careerPack);

    const facts = careerCofounderFactsOf(w, "a-alias");
    expect(facts.role).toBe("RoleUnstated");
    expect(facts.commitment).toBe("CommitmentUnstated");
    expect(facts.idea).toBe("IdeaUnstated");
    expect(facts.stage).toBe("StageUnstated");
    expect(facts.risk).toBe("RiskUnstated");
    expect(Object.isFrozen(facts)).toBe(true);
  });

  it("rejects self/alias pairs, clamps non-negative membership capacity, and handles missing members/prototype entityTags safely", () => {
    const input = {
      ...emptyInput(NOW),
      members: [baseMember("a", { homeCity: "sf", apps: ["career"] })],
      idAliases: { "a-alias": "a" },
      entityTags: {},
    };
    const w = new World(input, resolveConfig(CAREER_ENGINE_CONFIG), localEmbed, careerPack);

    expect(careerCofounderPair(w, "a", "a-alias")).toBe(false);
    expect(careerCofounderTags(w, "unknown")).toEqual({ offers: [], seeks: [], interests: [] });
    expect(cofounderStructuredTagsFor(w, "constructor")).toEqual([]);
    const mem = careerCofounderMembership(w, "a-alias");
    if (mem) expect(mem.capacity).toBeGreaterThanOrEqual(0);

    const pA = { id: "a", memberId: "a", lane: "Cofounder", side: "Peer", market: "sf", capacity: 1, offers: [], seeks: [], interests: [], standing: 0, uncertainty: 0 } as unknown as MatchProfile;
    const pAlias = { ...pA, id: "a-alias", memberId: "a-alias" } as unknown as MatchProfile;
    expect(cofounderBasePackValue(w, pA, pAlias)).toBe(0);
    expect(cofounderPackValue(w, pA, pAlias)).toBe(0);
    expect(Object.isFrozen(careerCofounderGenerator)).toBe(true);
  });

  it("canonicalizes member aliases in careerCofounderMarkets, careerMarkets, and World.location", () => {
    const input = {
      ...emptyInput(NOW),
      members: [baseMember("ari", { homeCity: "nyc", apps: ["career"] })],
      facets: [
        {
          ...facet("ari", 1, "fact", "remote", ["cofounder:remote:ok"], "matchable"),
          app: "career" as const,
          confirmedByMember: true,
        },
      ],
      idAliases: { "ari-alias": "ari" },
    };
    const w = new World(input, resolveConfig(CAREER_ENGINE_CONFIG), localEmbed, careerPack);

    const canonicalMarkets = careerCofounderMarkets(w, "ari");
    expect(canonicalMarkets.length).toBeGreaterThan(1);
    expect(careerCofounderMarkets(w, "ari-alias")).toEqual(canonicalMarkets);
    expect(careerMarkets(w, "ari-alias")).toEqual(careerMarkets(w, "ari"));
    const locAlias = w.location("ari-alias", NOW, NOW + 3600_000);
    const locCanon = w.location("ari", NOW, NOW + 3600_000);
    expect([...locAlias.keys()]).toEqual([...locCanon.keys()]);
  });
});
