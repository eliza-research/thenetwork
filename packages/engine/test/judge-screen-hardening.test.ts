import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { parseScreenVerdict, screenSnapshot } from "../src/judgeScreen.ts";
import { randomWorld } from "../src/testkit.ts";
import { World } from "../src/world.ts";

describe("judgeScreen hardening", () => {
  test("parseScreenVerdict ignores prototype-inherited accept_probability keys and rejects non-plain accept_probability", () => {
    const proto = Object.prototype as Record<string, unknown>;
    const origP1 = proto.P1;
    try {
      proto.P1 = 0.91;
      const base = {
        reasoning: "clear mutual overlap",
        dealbreaker: false,
        verdict: "yes",
        match_probability: 0.82,
        accept_probability: { P2: 0.75 },
        member_why: "Shared schedule and interests.",
      };
      // P1 is missing as an own property on accept_probability; inherited Object.prototype.P1 must be rejected
      expect(() => parseScreenVerdict(base, ["P1", "P2"])).toThrow(/accept_probability\.P1/);

      // Array / non-plain accept_probability must also be rejected even when attending is empty
      expect(() =>
        parseScreenVerdict({ ...base, accept_probability: [0.8, 0.9] }, []),
      ).toThrow(/accept_probability/);

      // Valid own properties pass
      const ok = parseScreenVerdict(
        { ...base, accept_probability: { P1: 0.85, P2: 0.75 } },
        ["P1", "P2"],
      );
      expect(ok.acceptProbability).toEqual({ P1: 0.85, P2: 0.75 });
    } finally {
      if (origP1 === undefined) delete proto.P1; else proto.P1 = origP1;
    }
  });

  test("parseScreenVerdict safely writes __proto__ attending ref as own property without mutating prototype", () => {
    const raw = {
      reasoning: "clear fit",
      dealbreaker: false,
      verdict: "yes",
      match_probability: 0.7,
      accept_probability: JSON.parse('{"__proto__": 0.65}'),
      member_why: "Good overlap.",
    };
    const res = parseScreenVerdict(raw, ["__proto__"]);
    expect(Object.hasOwn(res.acceptProbability, "__proto__")).toBe(true);
    expect(res.acceptProbability["__proto__"]).toBe(0.65);
    expect(Object.getPrototypeOf(res.acceptProbability)).toBe(Object.prototype);
  });

  test("screenSnapshot deep-clones and deep-freezes cached snapshot against nested and top-level caller mutation", () => {
    const input = randomWorld({ seed: 11, members: 10, minors: false });
    const firstFacet = input.facets[0];
    const origTagCount = firstFacet?.tags?.length ?? 0;
    const origMemberCount = input.members.length;
    const w = new World(input, resolveConfig({ seed: 11 }), localEmbed);
    const snap1 = screenSnapshot(w);
    const snap2 = screenSnapshot(w);
    expect(snap1).toBe(snap2);
    expect(Object.isFrozen(snap1)).toBe(true);
    expect(Object.isFrozen(snap1.members)).toBe(true);
    expect(Object.isFrozen(snap1.facets)).toBe(true);
    expect(Object.isFrozen(snap1.intents)).toBe(true);
    expect(Object.isFrozen(snap1.presence)).toBe(true);
    expect(Object.isFrozen(snap1.edges)).toBe(true);
    if (snap1.facets.length > 0 && snap1.facets[0].tags) {
      expect(Object.isFrozen(snap1.facets[0])).toBe(true);
      expect(Object.isFrozen(snap1.facets[0].tags)).toBe(true);
      expect(() => {
        (snap1.facets[0].tags as string[]).push("poisoned-tag");
      }).toThrow(TypeError);
    }
    if (firstFacet?.tags) {
      firstFacet.tags.push("mutated-after-snapshot");
      expect(snap1.facets[0].tags?.length).toBe(origTagCount);
    }
    expect(() => {
      (snap1.members as unknown[]).push({} as never);
    }).toThrow(TypeError);
    expect(() => {
      (snap1.intents as unknown[]).push({} as never);
    }).toThrow(TypeError);
    // Mutating original top-level array on input does not affect cached snapshot.
    input.members.pop();
    expect(snap1.members.length).toBe(origMemberCount);
  });

  test("screenSnapshot makes nested Set, Map, and Date clones genuinely immutable against direct and prototype mutation", () => {
    const input = randomWorld({ seed: 13, members: 6, minors: false }) as unknown as Record<string, unknown>;
    const origSet = new Set(["alpha"]);
    const origMap = new Map<string, { score: number }>([["k", { score: 1 }]]);
    const origDate = new Date("2026-12-22T00:00:00.000Z");
    input.extraMeta = { tags: origSet, scores: origMap, createdAt: origDate };

    const w = new World(input as never, resolveConfig({ seed: 13 }), localEmbed);
    const snap = screenSnapshot(w) as unknown as {
      extraMeta: { tags: Set<string>; scores: Map<string, { score: number }>; createdAt: Date };
    };

    expect(snap.extraMeta.tags instanceof Set).toBe(true);
    expect(snap.extraMeta.scores instanceof Map).toBe(true);
    expect(snap.extraMeta.createdAt instanceof Date).toBe(true);
    expect(Object.isFrozen(snap.extraMeta.tags)).toBe(true);
    expect(Object.isFrozen(snap.extraMeta.scores)).toBe(true);
    expect(Object.isFrozen(snap.extraMeta.createdAt)).toBe(true);

    // Reads continue to work
    expect(snap.extraMeta.tags.has("alpha")).toBe(true);
    expect([...snap.extraMeta.tags]).toEqual(["alpha"]);
    expect(snap.extraMeta.scores.get("k")).toEqual({ score: 1 });
    expect(snap.extraMeta.createdAt.toISOString()).toBe("2026-12-22T00:00:00.000Z");

    // Direct mutations throw TypeError
    expect(() => snap.extraMeta.tags.add("poison")).toThrow(TypeError);
    expect(() => snap.extraMeta.tags.delete("alpha")).toThrow(TypeError);
    expect(() => snap.extraMeta.tags.clear()).toThrow(TypeError);
    expect(() => snap.extraMeta.scores.set("bad", { score: 9 })).toThrow(TypeError);
    expect(() => snap.extraMeta.scores.delete("k")).toThrow(TypeError);
    expect(() => snap.extraMeta.scores.clear()).toThrow(TypeError);
    expect(() => { snap.extraMeta.scores.get("k")!.score = 99; }).toThrow(TypeError);
    expect(() => snap.extraMeta.createdAt.setTime(0)).toThrow(TypeError);
    expect(() => snap.extraMeta.createdAt.setUTCFullYear(1999)).toThrow(TypeError);

    // Prototype call bypasses also throw TypeError
    expect(() => Set.prototype.add.call(snap.extraMeta.tags, "bypass")).toThrow(TypeError);
    expect(() => Map.prototype.set.call(snap.extraMeta.scores, "bypass", { score: 0 })).toThrow(TypeError);
    expect(() => Date.prototype.setTime.call(snap.extraMeta.createdAt, 0)).toThrow(TypeError);

    // Original input mutations do not leak into the cached snapshot
    origSet.add("later");
    origMap.set("later", { score: 2 });
    origDate.setTime(0);
    expect(snap.extraMeta.tags.size).toBe(1);
    expect(snap.extraMeta.scores.size).toBe(1);
    expect(snap.extraMeta.createdAt.toISOString()).toBe("2026-12-22T00:00:00.000Z");
  });
});
