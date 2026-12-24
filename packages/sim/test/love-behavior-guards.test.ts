import { describe, expect, it } from "vitest";
import { LoveBehavior } from "../src/apps/love/behavior.ts";
import { LoveOracle, type DateOutcome } from "../src/apps/love/oracle.ts";
import { generateLovePersonas, SLOTS } from "../src/apps/love/persona.ts";
import { createLoveWorld } from "../src/apps/love/world.ts";

describe("LoveBehavior hardening", () => {
  const personas = generateLovePersonas({ seed: 7, perCity: 10 });
  const oracle = new LoveOracle(personas, 7);
  const behavior = new LoveBehavior(oracle, 7);
  const a = personas[0]!.id;
  const b = personas[1]!.id;

  it("rejects negative, non-numeric, or non-finite photoNoiseSd at world setup, probe, and reveal while allowing 0", () => {
    expect(() =>
      createLoveWorld({
        seed: 13,
        weeks: 1,
        perCity: 6,
        platform: { photos: { noiseSd: -0.5, consent: 1 } },
      }),
    ).toThrow(RangeError);
    expect(() =>
      createLoveWorld({
        seed: 13,
        weeks: 1,
        perCity: 6,
        platform: { photos: { noiseSd: "bad" as unknown as number, consent: 1 } },
      }),
    ).toThrow(RangeError);
    expect(() =>
      createLoveWorld({
        seed: 13,
        weeks: 1,
        perCity: 6,
        platform: { photos: { noiseSd: 0, consent: 1 } },
      }),
    ).not.toThrow();

    expect(() =>
      behavior.answerProbe(
        a,
        "f-bad-photo",
        { week: 0, city: oracle.p(a).hidden.homeCity, activity: "coffee", asked: true, photo: { of: b, noiseSd: -0.5 } },
        [0],
      ),
    ).toThrow(RangeError);

    expect(() => behavior.backsOut(a, b, "c1", true, Number.NaN)).toThrow(RangeError);
    expect(() => behavior.backsOut(a, b, "c1", true, -0.5)).toThrow(RangeError);
    expect(() => behavior.backsOut(a, b, "c1", true, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(typeof behavior.backsOut(a, b, "c1", true, 0)).toBe("boolean");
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
    const base = structuredClone(personas[0]!);
    const target = 3;
    base.hidden.adversary = undefined;
    base.hidden.replyProb = 1;
    base.hidden.appetite = 1;
    base.hidden.availability = { slotFree: Array(SLOTS.length).fill(1), shock: 0 };
    base.stated.usuallyFree = [SLOTS[target]!];
    const customOracle = new LoveOracle([base], 7);
    const customBehavior = new LoveBehavior(customOracle, 7);

    let counter: number[] | undefined;
    for (let i = 0; i < 30; i += 1) {
      const ans = customBehavior.answerProbe(
        base.id,
        `f-alt-${i}`,
        { week: 0, city: base.hidden.homeCity, activity: "coffee", asked: true },
        [],
        [target, target, target, -1, 999, Number.NaN],
      );
      if (ans.counter) {
        counter = ans.counter;
        break;
      }
    }
    expect(counter).toEqual([target]);
  });
});
