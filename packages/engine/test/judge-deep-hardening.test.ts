import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { gateMemberFacing, hardGate, parseDeepVerdict, RUBRIC_KEYS } from "../src/judgeDeep.ts";
import { randomWorld } from "../src/testkit.ts";
import type { Candidate, EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

function makeWorldWithAliasAndAltPrivate(): { w: World; mA: string; mB: string; mAlt: string } {
  const base = randomWorld({ seed: 7, members: 12, minors: false });
  const mA = base.members[0]!;
  const mB = { ...base.members[1]!, prefs: { ...base.members[1]!.prefs, romanceOptIn: false } };
  const mAlt = base.members[2]!;
  const input: EngineInput = {
    ...base,
    members: [mA, mB, mAlt, ...base.members.slice(3)],
    idAliases: { alias_a: mA.id, alias_b: mB.id, alias_alt: mAlt.id },
    facets: [
      ...base.facets,
      {
        id: "f_priv_alt_orchid",
        memberId: mAlt.id,
        kind: "note",
        value: "xylophoneorchidarium",
        visibility: "agent_private",
        basis: "stated",
        source: "intake",
        confidence: 0.9,
        updatedAt: base.now - DAY,
      } as unknown as EngineInput["facets"][number],
    ],
  };
  return { w: new World(input, resolveConfig({ seed: 7 }), localEmbed), mA: mA.id, mB: mB.id, mAlt: mAlt.id };
}

describe("judgeDeep hardening", () => {
  test("RUBRIC_KEYS is frozen against runtime mutation", () => {
    expect(Object.isFrozen(RUBRIC_KEYS)).toBe(true);
    expect(() => {
      (RUBRIC_KEYS as unknown as string[]).push("injected");
    }).toThrow(TypeError);
  });

  test("hardGate passes canonicalized participants to pack.hardGate (aliases do not crash or bypass)", () => {
    const { w } = makeWorldWithAliasAndAltPrivate();
    const reason = hardGate(w, {
      participants: ["alias_a", "alias_b"],
      category: "romance",
    });
    expect(reason).toBe("romance_opt_out");
  });

  test("parseDeepVerdict ignores prototype-inherited rubric, would_thank_us, and member_why keys and rejects non-plain rubric", () => {
    const proto = Object.prototype as Record<string, unknown>;
    const origRisk = proto.risk_safety;
    const origP1 = proto.P1;
    try {
      proto.risk_safety = 5;
      proto.P1 = "yes";
      const validRubric: Record<string, number> = {};
      for (const k of RUBRIC_KEYS) {
        if (k !== "risk_safety") validRubric[k] = 4;
      }
      const raw = {
        steelman_for: "strong mutual overlap",
        steelman_against: "timing risk",
        reasoning: "solid fit overall",
        verdict: "yes",
        match_probability: 0.8,
        rubric: validRubric,
        would_thank_us: {},
        member_why: {},
      };
      expect(() => parseDeepVerdict(raw, ["P1", "P2"])).toThrow(/rubric\.risk_safety/);
      expect(() =>
        parseDeepVerdict({ ...raw, rubric: [4, 4, 4, 4, 4, 4, 4, 4, 4] }, ["P1"]),
      ).toThrow(/rubric/);

      const fullRubric: Record<string, number> = { ...validRubric, risk_safety: 4 };
      const parsed = parseDeepVerdict({ ...raw, rubric: fullRubric }, ["P1"]);
      expect(parsed.wouldThankUs.P1).toBe("unsure");
      expect(parsed.memberWhy.P1).toBe("");
    } finally {
      if (origRisk === undefined) delete proto.risk_safety; else proto.risk_safety = origRisk;
      if (origP1 === undefined) delete proto.P1; else proto.P1 = origP1;
    }
  });

  test("gateMemberFacing checks alternates private vocabulary and rejects prototype ref lookups", () => {
    const { w, mA, mB, mAlt } = makeWorldWithAliasAndAltPrivate();
    const cand = {
      id: "cand_1",
      participants: [mA, mB],
      alternates: ["alias_alt"],
      category: "social",
      lane: "social",
    } as unknown as Candidate;
    const verdict = {
      pass: 3 as const,
      evidenceReview: "",
      steelmanFor: "ok",
      steelmanAgainst: "ok",
      rubric: Object.fromEntries(RUBRIC_KEYS.map(k => [k, 4])) as Record<(typeof RUBRIC_KEYS)[number], number>,
      wouldThankUs: { P1: "yes" as const, P2: "yes" as const },
      reasoning: "ok",
      citedFacts: [],
      verdict: "yes" as const,
      matchProbability: 0.8,
      memberWhy: {
        P1: "You both enjoy xylophoneorchidarium events this week",
        P2: "You share an easy schedule overlap for coffee",
        toString: "Safe text under prototype ref name",
      },
      reasoningFirst: true,
    };
    const res = gateMemberFacing(w, cand, verdict, { P1: mA, P2: mB });
    expect(res.why).toEqual({ [mB]: "You share an easy schedule overlap for coffee" });
    const byRef = Object.fromEntries(res.rejected.map(r => [r.ref, r.reasons]));
    expect(Object.keys(byRef).sort()).toEqual(["P1", "toString"]);
    expect(byRef.P1!.length).toBeGreaterThan(0);
    expect(byRef.toString).toEqual(["unknown_ref"]);
  });
});
