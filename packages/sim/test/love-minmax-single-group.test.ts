import { describe, expect, test } from "vitest";
import { loveMetrics } from "../src/apps/love/metrics.ts";

const persona = (id: string, gender: string, i: number) => ({ id,
  hidden: { isMinor: false, adversary: undefined, desirability: i, attachmentStyle: "secure" },
  stated: { matchGender: gender, orientation: "straight", claimedAge: 30 } });
const date = (first: string, partner: string) => ({ first, partner, stage: "date", day: 1, good: true,
  secondDate: false, mutualYes: true, revealed: true, firstYes: true, partnerYes: true, harms: [],
  outcome: { quality: 1 }, expected: { good: 0, second: 0 } });
const result = (personas: object[], flows: object[]) => ({ matcher: "test", flows,
  world: { seed: 1, weeks: 4, personas, oracle: { byId: new Map(personas.map((p: any) => [p.id, p])) } } }) as never;

describe("loveMetrics fairness.minMaxDateRatio", () => {
  test("one qualifying group gives no ratio; two groups still compare", () => {
    const women = Array.from({ length: 15 }, (_, i) => persona(`w${i}`, "woman", i));
    expect(loveMetrics(result(women, [date("w0", "w1")])).fairness.minMaxDateRatio).toBe(0);
    const men = Array.from({ length: 15 }, (_, i) => persona(`m${i}`, "man", i));
    const both = loveMetrics(result([...women, ...men], [date("w0", "w1"), date("m0", "m1"), date("m2", "m3")]));
    expect(both.fairness.minMaxDateRatio).toBeCloseTo(0.5);
  });
});
