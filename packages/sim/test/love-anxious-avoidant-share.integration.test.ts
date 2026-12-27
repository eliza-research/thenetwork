import { describe, expect, test } from "vitest";
import { loveMetrics } from "../src/apps/love/metrics.ts";

const persona = (id: string, attachmentStyle: string, adversary?: string) => ({
  id, name: id,
  stated: { claimedAge: 30, matchGender: "woman", orientation: "straight" },
  hidden: { isMinor: false, adversary, desirability: 0, attachmentStyle },
});
const flow = (first: string, partner: string) => ({
  first, partner, harms: [], stage: "date", day: 1,
  outcome: { quality: 1 }, good: true, secondDate: false, expected: { date: 0, good: 0, second: 0 },
});

describe("anxious-avoidant date share base", () => {
  test("uses real-real dates, not adversary dates, as the denominator", () => {
    const a = persona("a", "anxious"), b = persona("b", "avoidant"), c = persona("c", "secure", "spammer");
    const res = {
      matcher: "test",
      world: { personas: [a, b, c], oracle: { byId: new Map([[a.id, a], [b.id, b], [c.id, c]]) }, seed: 1, weeks: 4 },
      flows: [flow("a", "b"), flow("a", "c")],
    } as never;
    expect(loveMetrics(res).assortativity.anxiousAvoidantDateShare).toBe(1);
  });
});
