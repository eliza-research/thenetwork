import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { lovePack, LOVE_ENGINE_DEFAULTS } from "../src/packs/love/index.ts";
import { loveJudge, loveJudgeContext } from "../src/packs/love/judge.ts";
import { LOVE_DEFAULT_OPTIONS } from "../src/packs/love/options.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import type { Candidate } from "../src/types.ts";
import { World } from "../src/world.ts";

function makeLoveWorld(): World {
  const m1 = baseMember("m1", { age: 28, homeCity: "nyc" });
  const m2 = baseMember("m2", { age: 29, homeCity: "nyc" });
  const m3 = baseMember("m3", { age: 27, homeCity: "nyc" });
  const input = {
    ...emptyInput(),
    members: [m1, m2, m3],
    facets: [
      facet("m1", 1, "preference", "woman", ["romance:is:woman"]),
      facet("m1", 2, "preference", "seeking men", ["romance:seeks:man"]),
      facet("m1", 3, "interest", "hiking", ["interest:hiking"]),
      facet("m1", 4, "interest", "hiking", ["interest:hiking"]),
      facet("m2", 1, "preference", "man", ["romance:is:man"]),
      facet("m2", 2, "preference", "seeking women", ["romance:seeks:woman"]),
      facet("m2", 3, "interest", "hiking", ["interest:hiking"]),
      facet("m3", 1, "preference", "woman", ["romance:is:woman"]),
      facet("m3", 2, "preference", "seeking women", ["romance:seeks:woman"]),
    ],
    idAliases: { "m1-alias": "m1", "m2-alias": "m2" },
  };
  return new World(input, resolveConfig(LOVE_ENGINE_DEFAULTS), localEmbed, lovePack);
}

describe("loveJudge hardening", () => {
  it("rejects self-pairs (both direct and via alias) in hardGate and loveJudgeContext", () => {
    const w = makeLoveWorld();
    const opts = LOVE_DEFAULT_OPTIONS;
    const judge = loveJudge(opts);

    const directSelf = {
      kind: "intro",
      category: "romance",
      format: "one_to_one",
      participants: ["m3", "m3"],
    } as unknown as Candidate;
    expect(judge.hardGate!(w, directSelf)).toBe("not_one_to_one");
    expect(loveJudgeContext(w, directSelf, opts)).toEqual({
      context: { error: "not a dating pair" },
      refs: {},
    });

    const aliasSelf = {
      kind: "intro",
      category: "romance",
      format: "one_to_one",
      participants: ["m1", "m1-alias"],
    } as unknown as Candidate;
    expect(judge.hardGate!(w, aliasSelf)).toBe("not_one_to_one");
    expect(loveJudgeContext(w, aliasSelf, opts)).toEqual({
      context: { error: "not a dating pair" },
      refs: {},
    });
  });

  it("resolves aliased member IDs in hardGate and loveJudgeContext and deduplicates shared_interests", () => {
    const w = makeLoveWorld();
    const opts = LOVE_DEFAULT_OPTIONS;
    const judge = loveJudge(opts);

    const aliasedPair = {
      kind: "intro",
      category: "romance",
      format: "one_to_one",
      participants: ["m1-alias", "m2-alias"],
    } as unknown as Candidate;
    expect(judge.hardGate!(w, aliasedPair)).toBeNull();
    const ctx = loveJudgeContext(w, aliasedPair, opts);
    expect(ctx.refs).toEqual({ P1: "m1", P2: "m2" });
    expect((ctx.context as Record<string, unknown>).error).toBeUndefined();
    const shared = (ctx.context as { shared_interests: string[] }).shared_interests;
    expect(new Set(shared).size).toBe(shared.length);
  });

  it("freezes the returned JudgePack rubric structure", () => {
    const judge = loveJudge(LOVE_DEFAULT_OPTIONS);
    expect(Object.isFrozen(judge.rubric)).toBe(true);
    expect(Object.isFrozen(judge.rubric.compact)).toBe(true);
  });
});
