import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { explain, privateVocabulary } from "../src/explain.ts";
import { randomWorld } from "../src/testkit.ts";
import type { Candidate, EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

function makeWorld(): { w: World; mA: string; mB: string; mVia: string; mAlt: string } {
  const base = randomWorld({ seed: 13, members: 12, minors: false });
  const mA = base.members[0]!;
  const mB = base.members[1]!;
  const mVia = base.members[2]!;
  const mAlt = base.members[3]!;
  const input: EngineInput = {
    ...base,
    idAliases: { alias_a: mA.id, alias_b: mB.id },
    facets: [
      ...base.facets,
      {
        id: "f_priv_a",
        memberId: mA.id,
        kind: "note",
        value: "quasarvelvetsecret",
        visibility: "agent_private",
        scope: "agent_private",
        tags: [],
        basis: "stated",
        source: "intake",
        confidence: 0.9,
        updatedAt: base.now - DAY,
      } as unknown as EngineInput["facets"][number],
      {
        id: "f_priv_via",
        memberId: mVia.id,
        kind: "note",
        value: "connectorzephyrhidden",
        visibility: "agent_private",
        scope: "agent_private",
        tags: [],
        basis: "stated",
        source: "intake",
        confidence: 0.9,
        updatedAt: base.now - DAY,
      } as unknown as EngineInput["facets"][number],
      {
        id: "f_priv_alt",
        memberId: mAlt.id,
        kind: "note",
        value: "alternateobsidianvault",
        visibility: "agent_private",
        scope: "agent_private",
        tags: [],
        basis: "stated",
        source: "intake",
        confidence: 0.9,
        updatedAt: base.now - DAY,
      } as unknown as EngineInput["facets"][number],
    ],
  };
  return {
    w: new World(input, resolveConfig({ seed: 13 }), localEmbed),
    mA: mA.id,
    mB: mB.id,
    mVia: mVia.id,
    mAlt: mAlt.id,
  };
}

describe("explain hardening", () => {
  test("privateVocabulary resolves member aliases so aliased private words are not missed", () => {
    const { w } = makeWorld();
    const vocab = privateVocabulary(w, ["alias_a"]);
    expect(vocab.has("quasarvelvetsecret")).toBe(true);
  });

  test("explain handles aliased participants without crashing and gates private words from via and alternates", () => {
    const { w, mVia, mAlt } = makeWorld();
    const cand = {
      id: "c_alias",
      kind: "one_to_one",
      category: "social",
      participants: ["alias_a", "alias_b"],
      via: mVia,
      alternates: [mAlt],
      evidence: {},
      objective: "Meet over connectorzephyrhidden and alternateobsidianvault",
      exploration: false,
    } as unknown as Candidate;
    const res = explain(w, cand);
    expect(res.objective).toBe("Proposed one to one");
    expect(typeof res.explanations["alias_a"]).toBe("string");
    expect(res.explanations["alias_a"]).not.toContain("connectorzephyrhidden");
    expect(res.explanations["alias_a"]).not.toContain("alternateobsidianvault");
  });

  test("explain ignores prototype-inherited deepWhy/verdict.why entries", () => {
    const { w, mA, mB } = makeWorld();
    const proto = Object.prototype as Record<string, unknown>;
    const orig = proto[mA];
    try {
      proto[mA] = "Forged explanation from Object.prototype";
      const cand = {
        id: "c_proto",
        kind: "one_to_one",
        category: "social",
        participants: [mA, mB],
        alternates: [],
        evidence: {},
        objective: "Coffee chat",
        exploration: false,
      } as unknown as Candidate;
      const res = explain(w, cand, { why: {} } as never, {});
      expect(res.explanations[mA]).not.toContain("Forged explanation from Object.prototype");
    } finally {
      if (orig === undefined) delete proto[mA]; else proto[mA] = orig;
    }
  });
});
