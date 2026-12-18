// The explanation leak checker (explain.ts) builds its vocabulary from non-shareable
// facets: their values, and the tags of matchable match-kind facets. Tags on facets
// outside `match` (agent_private, opportunity_specific, boundary/preference kinds)
// never entered the vocabulary, so judge "why" text could repeat those tag words to
// the other participant even though the facet itself is never shareable.
import { describe, expect, it } from "vitest";
import { DAY, type Facet, type Member, type MemberId } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { privateVocabulary } from "../src/explain.ts";
import { networkPack } from "../src/packs/network/index.ts";
import type { EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 11, 18, 16, 0, 0);

function baseMember(id: MemberId): Member {
  return {
    id,
    name: id,
    age: 29,
    joinedAt: NOW - 14 * DAY,
    state: "normal",
    homeCity: "nyc",
    unansweredProactive: 0,
    apps: ["ntwrk"],
    prefs: {
      categoriesOptIn: ["help", "social", "professional", "romance"],
      romanceOptIn: true,
      formats: ["one_to_one", "small_group"],
      quietHours: [22, 8],
      maxTravelMinutes: 45,
      onlyWhenAsked: false,
    },
  };
}

const facet = (over: Partial<Facet> & Pick<Facet, "id" | "kind" | "value" | "tags" | "scope">): Facet => ({
  memberId: "u1",
  provenance: "said",
  confidence: 0.9,
  ...over,
});

describe("privateVocabulary facet tags", () => {
  it("covers tags on non-shareable facets outside the match set", () => {
    const input: EngineInput = {
      now: NOW,
      members: [baseMember("u1"), baseMember("u2")],
      facets: [
        // agent_private: never in `match`, so its tag was invisible to the checker.
        facet({ id: "f1", kind: "fact", value: "weekly appointments downtown", tags: ["oncology"], scope: "agent_private", sensitive: "health" }),
        // Short sensitive tag on an agent_private facet: kept however short, like a value word.
        facet({ id: "f2", kind: "fact", value: "weekly evening meetings", tags: ["aa"], scope: "agent_private", sensitive: "health" }),
        // boundary kind: matchable scope but not a match kind, so not in `match` either.
        facet({ id: "f3", kind: "boundary", value: "quiet evenings at home", tags: ["teetotal"], scope: "matchable" }),
        // opportunity_specific: excluded from `match` by scope.
        facet({ id: "f4", kind: "interest", value: "weekend group dinners", tags: ["matchmaking"], scope: "opportunity_specific" }),
        // Shareable tag: public vocabulary, must stay out of the leak set.
        facet({ id: "f5", kind: "interest", value: "trail running", tags: ["hiking"], scope: "shareable" }),
      ],
      intents: [],
      presence: [],
      edges: [],
      recentProposals: [],
      events: [],
      exchangeItems: [],
    };
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, networkPack);
    const vocab = privateVocabulary(w, ["u1", "u2"]);
    expect(vocab.has("oncology")).toBe(true);
    expect(vocab.has("aa")).toBe(true);
    expect(vocab.has("teetotal")).toBe(true);
    expect(vocab.has("matchmaking")).toBe(true);
    expect(vocab.has("hiking")).toBe(false);
  });
});
