import { describe, expect, it } from "vitest";
import { LoveBehavior } from "../src/apps/love/behavior.ts";
import { LoveOracle, type DateOutcome } from "../src/apps/love/oracle.ts";
import { generateLovePersonas } from "../src/apps/love/persona.ts";

describe("LoveBehavior hardening", () => {
  const personas = generateLovePersonas({ seed: 7, perCity: 10 });
  const oracle = new LoveOracle(personas, 7);
  const behavior = new LoveBehavior(oracle, 7);
  const a = personas[0]!.id;
  const b = personas[1]!.id;

  it("rejects negative or non-finite photoNoiseSd in backsOut", () => {
    expect(() => behavior.backsOut(a, b, "c1", true, Number.NaN)).toThrow(RangeError);
    expect(() => behavior.backsOut(a, b, "c1", true, -0.5)).toThrow(RangeError);
    expect(() => behavior.backsOut(a, b, "c1", true, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(typeof behavior.backsOut(a, b, "c1", true, 0.5)).toBe("boolean");
  });

  it("clamps non-finite enjoyment scores in feedback so rating stays an integer in 1..5", () => {
    const outcome = {
      ea: Number.NaN,
      eb: Number.POSITIVE_INFINITY,
      wantsSecondA: false,
      wantsSecondB: true,
      bothWantSecond: false,
    } as unknown as DateOutcome;
    const fbA = behavior.feedback(a, "c-fb", outcome, "a");
    const fbB = behavior.feedback(b, "c-fb", outcome, "b");
    expect(Number.isInteger(fbA.rating) && fbA.rating >= 1 && fbA.rating <= 5).toBe(true);
    expect(Number.isInteger(fbB.rating) && fbB.rating >= 1 && fbB.rating <= 5).toBe(true);
  });

  it("deduplicates and bounds-checks counter-offer alternatives in answerProbe", () => {
    const p = oracle.p(a);
    const freeSlots = oracle.freeSlots(a, 0, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    if (!freeSlots.length) return;
    const target = freeSlots[0]!;
    const ans = behavior.answerProbe(
      a,
      "f-alt",
      { week: 0, city: p.hidden.homeCity, activity: "coffee", asked: true },
      [],
      [target, target, target, -1, 999, Number.NaN],
    );
    if (ans.counter) {
      expect(ans.counter.every(s => Number.isInteger(s) && s >= 0 && s < 11)).toBe(true);
      expect(new Set(ans.counter).size).toBe(ans.counter.length);
    }
  });
});
