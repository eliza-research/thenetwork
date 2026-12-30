import { describe, expect, test } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import type { EntityId, MatchProfile } from "../src/match/profile.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { memberTags, networkVectors, pairPassesVectorGuard } from "../src/packs/network/vectors.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

describe("network vectors minor, domain-rung, and packBound guards", () => {
  test("pairPassesVectorGuard rejects minors for parent_support_adult intents", () => {
    const input = emptyInput();
    input.members.push(baseMember("adult1", { age: 34 }), baseMember("minor1", { age: 16 }));
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    const intent = {
      id: "i-parent",
      memberId: "adult1" as MemberId,
      objective: "meet other parents for parenting support",
      category: "social" as const,
      horizonDays: 30,
      status: "active" as const,
      createdAt: input.now - 1000,
    };
    expect(pairPassesVectorGuard(w, "adult1" as MemberId, "minor1" as MemberId, intent)).toBe(false);
    expect(pairPassesVectorGuard(w, "minor1" as MemberId, "adult1" as MemberId, intent)).toBe(false);
  });

  test("memberTags excludes adult ontology statedConnections for minors", () => {
    const input = emptyInput();
    input.members.push(baseMember("minor1", { age: 15 }));
    input.facets.push({
      id: "f-minor-ont",
      memberId: "minor1" as MemberId,
      kind: "offer",
      value: "offers mentorship",
      tags: ["hv:conn:step_ahead_mentorship", "hv:role:mentor", "hv:dom:startups"],
      scope: "matchable",
      provenance: "vouched",
      confidence: 1,
      source: "chat",
      observedAt: input.now - 1000,
    });
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    const tags = memberTags(w, "minor1" as MemberId);
    expect([...tags.offers].some(t => t.startsWith("ont_"))).toBe(false);
    expect([...tags.interests].some(t => t.startsWith("ont_"))).toBe(false);
  });

  test("Mentor packValue selects a compatible shared domain rung deterministically and ignores prototype keys", () => {
    const makeWorld = (reverseFacetOrder: boolean) => {
      const input = emptyInput();
      input.members.push(baseMember("seeker", { age: 26 }), baseMember("mentor", { age: 38 }));
      const seekerFacets = [
        { id: "s1", tags: ["rung:chess:1"] },
        { id: "s2", tags: ["rung:systems:3"] },
      ];
      if (reverseFacetOrder) seekerFacets.reverse();
      for (const f of seekerFacets) {
        input.facets.push({
          id: f.id,
          memberId: "seeker" as MemberId,
          kind: "skill",
          value: f.id,
          tags: f.tags,
          scope: "matchable",
          provenance: "vouched",
          confidence: 1,
          source: "chat",
          observedAt: input.now - 1000,
        });
      }
      input.facets.push({
        id: "m1",
        memberId: "mentor" as MemberId,
        kind: "skill",
        value: "mentor rungs",
        tags: ["rung:chess:8", "rung:systems:5"],
        scope: "matchable",
        provenance: "vouched",
        confidence: 1,
        source: "chat",
        observedAt: input.now - 1000,
      });
      return new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    };

    const profile = (memberId: MemberId, side: "Seeking" | "Offering"): MatchProfile => ({
      id: `${memberId}/Mentor/${side}` as EntityId,
      memberId,
      lane: "Mentor",
      side,
      market: "nyc",
      capacity: 1,
      offers: side === "Offering" ? [1] : [],
      seeks: side === "Seeking" ? [1] : [],
      interests: [1],
      standing: 50,
      uncertainty: 0,
      ordinal: 0,
      traits: [],
    });

    const pSeek = profile("seeker" as MemberId, "Seeking");
    const pMent = profile("mentor" as MemberId, "Offering");
    const v1 = networkVectors.packValue!(makeWorld(false), pSeek, pMent);
    const v2 = networkVectors.packValue!(makeWorld(true), pSeek, pMent);
    // systems (3 -> 5, delta=2) is a valid step-ahead match; chess (1 -> 8, delta=7) must not zero out the pair.
    expect(v1).toBeGreaterThan(0);
    expect(v1).toBe(v2);

    // Prototype key "toString" on seeker must not match Object.prototype.toString on mentor.
    const protoInput = emptyInput();
    protoInput.members.push(baseMember("seeker", { age: 26 }), baseMember("mentor", { age: 38 }));
    protoInput.facets.push(
      {
        id: "sp",
        memberId: "seeker" as MemberId,
        kind: "skill",
        value: "proto",
        tags: ["rung:toString:1"],
        scope: "matchable",
        provenance: "vouched",
        confidence: 1,
        source: "chat",
        observedAt: protoInput.now - 1000,
      },
      {
        id: "mp",
        memberId: "mentor" as MemberId,
        kind: "skill",
        value: "high",
        tags: ["rung:systems:9"],
        scope: "matchable",
        provenance: "vouched",
        confidence: 1,
        source: "chat",
        observedAt: protoInput.now - 1000,
      },
    );
    const wp = new World(protoInput, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    // Fallback topRung is (1, 9) -> delta=8 > 4.0 -> must be rejected (0), not bypassed by NaN from Object.prototype.toString!
    expect(networkVectors.packValue!(wp, pSeek, pMent)).toBe(0);
  });

  test("networkVectors.packBound dominates packValue even when MatchProfile.packClass is omitted", () => {
    const input = emptyInput();
    input.members.push(baseMember("a", { age: 28 }), baseMember("b", { age: 32 }));
    input.facets.push(
      {
        id: "fa",
        memberId: "a" as MemberId,
        kind: "skill",
        value: "speaks spanish",
        tags: ["lang_native:es", "lang_learn:fr", "rung:systems:3"],
        scope: "matchable",
        provenance: "vouched",
        confidence: 1,
        source: "chat",
        observedAt: input.now - 1000,
      },
      {
        id: "fb",
        memberId: "b" as MemberId,
        kind: "skill",
        value: "speaks french",
        tags: ["lang_native:fr", "lang_learn:es", "rung:systems:5"],
        scope: "matchable",
        provenance: "vouched",
        confidence: 1,
        source: "chat",
        observedAt: input.now - 1000,
      },
    );
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    const pa: MatchProfile = {
      id: "a/Mentor/Seeking" as EntityId,
      memberId: "a" as MemberId,
      lane: "Mentor",
      side: "Seeking",
      market: "nyc",
      capacity: 1,
      offers: [],
      seeks: [1],
      interests: [],
      standing: 50,
      uncertainty: 0,
      ordinal: 0,
      traits: [],
    };
    const pb: MatchProfile = {
      id: "b/Mentor/Offering" as EntityId,
      memberId: "b" as MemberId,
      lane: "Mentor",
      side: "Offering",
      market: "nyc",
      capacity: 1,
      offers: [1],
      seeks: [],
      interests: [],
      standing: 50,
      uncertainty: 0,
      ordinal: 0,
      traits: [],
    };
    const val = networkVectors.packValue!(w, pa, pb);
    const bnd = networkVectors.packBound!(w, pa, pb);
    expect(val).toBeLessThanOrEqual(bnd);
  });
});
