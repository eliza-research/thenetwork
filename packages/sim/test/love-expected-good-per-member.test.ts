import { expect, it } from "vitest";
import { loveMetrics } from "../src/apps/love/metrics.ts";
import type { LoveRunResult } from "../src/apps/love/world.ts";

const persona = (id: string, hidden: Record<string, unknown> = {}) => ({
  id,
  stated: { claimedAge: 30, matchGender: "woman", orientation: "straight" },
  hidden: { isMinor: false, adversary: undefined, desirability: 0, attachmentStyle: "secure", ...hidden },
});

const flow = (first: string, partner: string, good: number) => ({
  first,
  partner,
  stage: "dropped_policy",
  harms: [],
  expected: { good, second: 0 },
});

const runWith = (flows: ReturnType<typeof flow>[]) => {
  const personas = [
    persona("r1"),
    persona("r2"),
    persona("adv", { adversary: "scammer" }),
    persona("minor", { isMinor: true }),
  ];
  return {
    matcher: "test",
    world: {
      seed: 1,
      weeks: 4,
      personas,
      oracle: { byId: new Map(personas.map((p) => [p.id, p])) },
    },
    flows,
  } as unknown as LoveRunResult;
};

it("counts expected good dates per real member, not per flow side", () => {
  const m = loveMetrics(runWith([
    flow("r1", "r2", 0.5),
    flow("r1", "adv", 0.5),
    flow("adv", "minor", 1),
  ]));
  // (0.5 * 2 real sides + 0.5 * 1 real side + 1 * 0) / 2 real members.
  expect(m.expected.goodPerMember).toBe(0.75);
  expect(m.expected.goodPerProposal).toBeCloseTo(2 / 3);
});

it("is unchanged when every flow side is a real member", () => {
  const m = loveMetrics(runWith([flow("r1", "r2", 0.5)]));
  expect(m.expected.goodPerMember).toBe(0.5);
});
