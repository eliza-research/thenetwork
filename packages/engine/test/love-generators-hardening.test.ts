import { DAY, type MemberId } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { localEmbed } from "../src/embed.ts";
import { firstOf, loveCandidateCount, loveGenerators, loveVectors } from "../src/packs/love/generators.ts";
import { lovePack, LOVE_ENGINE_DEFAULTS } from "../src/packs/love/index.ts";
import { LOVE_DEFAULT_OPTIONS } from "../src/packs/love/options.ts";
import { loveProfiles, type LoveProfile } from "../src/packs/love/profile.ts";
import { LOVE_MATCH_LANE } from "../src/packs/love/rules.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 9, 12, 12);

function buildLoveInput(daters: readonly { id: MemberId; is: "woman" | "man"; seeks: "woman" | "man" }[]) {
  const input = emptyInput(NOW);
  for (const d of daters) {
    input.members.push(baseMember(d.id, { homeCity: "nyc", prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } }));
    input.facets.push(
      facet(d.id, 0, "preference", "Private dating preferences", [
        `romance:is:${d.is}`, `romance:seeks:${d.seeks}`, "romance:age:18-65", "love:zip:11222", "love:max_miles:10", "interest:jazz",
      ], "agent_private"),
    );
  }
  return input;
}

describe("love pack generators hardening", () => {
  test("firstOf ignores future or non-finite lastAskAt instead of treating Infinity as fresher", () => {
    const input = buildLoveInput([
      { id: "a", is: "woman", seeks: "man" },
      { id: "b", is: "man", seeks: "woman" },
    ]);
    const profiles = loveProfiles(input);
    const a = { ...profiles.get("a")!, history: { ...profiles.get("a")!.history, lastAskAt: Number.POSITIVE_INFINITY, yes: 0, no: 0, silent: 5 } } as LoveProfile;
    const b = { ...profiles.get("b")!, history: { ...profiles.get("b")!.history, lastAskAt: NOW - DAY, yes: 5, no: 0, silent: 0 } } as LoveProfile;

    expect(firstOf(a, b, NOW)[0].id).toBe("b");
    expect(firstOf(b, a, NOW)[0].id).toBe("b");

    const futureA = { ...a, history: { ...a.history, lastAskAt: NOW + 2 * DAY } } as LoveProfile;
    expect(firstOf(futureA, b, NOW)[0].id).toBe("b");
  });

  test("loveVectors.memberships clamps negative capacity to 0 when recentProactive exceeds weeklyCapacity", () => {
    const input = buildLoveInput([{ id: "alice", is: "woman", seeks: "man" }]);
    const w = new World(input, LOVE_ENGINE_DEFAULTS, localEmbed, lovePack);
    const mi = w.get("alice")!;
    (mi as { recentProactive: number }).recentProactive = 20;
    const vec = loveVectors(LOVE_DEFAULT_OPTIONS);
    const memberships = vec.memberships(w, "alice");
    expect(memberships.length).toBeGreaterThan(0);
    for (const mem of memberships) {
      expect(mem.capacity).toBe(0);
    }
  });

  test("loveVectors.segment returns frozen partners and isolates cache per World", () => {
    const input = buildLoveInput([{ id: "alice", is: "woman", seeks: "man" }]);
    const w1 = new World(input, LOVE_ENGINE_DEFAULTS, localEmbed, lovePack);
    const w2 = new World(input, LOVE_ENGINE_DEFAULTS, localEmbed, lovePack);
    const vec = loveVectors(LOVE_DEFAULT_OPTIONS);
    const entity = { id: "alice", memberId: "alice", lane: LOVE_MATCH_LANE, side: "Peer" as const, market: "nyc" as const, capacity: 1 };
    const seg1 = vec.segment!(w1, entity);
    const seg2 = vec.segment!(w2, entity);
    expect(seg1).toBeDefined();
    expect(seg2).toBeDefined();
    expect(Object.isFrozen(seg1!.partners)).toBe(true);
    expect(seg1!.partners).not.toBe(seg2!.partners);
  });

  test("loveGenerators skips self-edges and non-finite edge values, and loveCandidateCount resolves aliases", () => {
    const input = buildLoveInput([
      { id: "alice", is: "woman", seeks: "man" },
      { id: "bob", is: "man", seeks: "woman" },
    ]);
    input.idAliases = { alice_old: "alice" };
    const w = new World(input, LOVE_ENGINE_DEFAULTS, localEmbed, lovePack);

    expect(loveCandidateCount(w, "alice_old")).toBe(loveCandidateCount(w, "alice"));

    const pa = w.match.profilesOf("alice")[0]!;
    const pa2 = { ...pa, id: "alice@nyc" as typeof pa.id };
    const pb = w.match.profilesOf("bob")[0]!;
    const fakeW = Object.create(w);
    Object.defineProperty(fakeW, "match", {
      value: {
        profileIn: (id: MemberId) => id === "alice" || id === "bob",
        profile: (id: string) => (id === pa.id ? pa : id === pa2.id ? pa2 : id === pb.id ? pb : undefined),
        edges: () => [
          { a: pa.id, b: pa2.id, value: 0.99 },
          { a: pa.id, b: pb.id, value: 0.7 },
          { a: pa.id, b: pb.id, value: Number.NaN },
        ],
      },
    });
    const [gen] = loveGenerators(LOVE_DEFAULT_OPTIONS);
    const cands = gen!.run({ w: fakeW, exclusions: new Map(), counts: new Map() } as any);
    expect(cands.length).toBe(1);
    expect(new Set(cands[0]!.participants).size).toBe(2);
    expect(Number.isFinite(cands[0]!.confidenceHint)).toBe(true);
  });
});
