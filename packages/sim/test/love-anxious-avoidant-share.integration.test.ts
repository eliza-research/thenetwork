import { describe, expect, test } from "vitest";
import { loveMetrics } from "../src/apps/love/metrics.ts";

type Persona = {
  id: string;
  stated: { claimedAge: number; matchGender: string; orientation: string };
  hidden: { isMinor: boolean; adversary?: string; desirability: number; attachmentStyle: string };
};

const persona = (id: string, attachmentStyle: string, adversary?: string): Persona => ({
  id,
  stated: { claimedAge: 30, matchGender: "woman", orientation: "straight" },
  hidden: { isMinor: false, adversary, desirability: 0, attachmentStyle },
});

const date = (first: string, partner: string) => ({
  first, partner, stage: "date", day: 1, good: true, secondDate: false,
  outcome: { quality: 1 }, expected: { good: 0, second: 0 }, harms: [],
});

function share(personas: Persona[], flows: ReturnType<typeof date>[]): number {
  const res = {
    matcher: "test",
    world: { seed: 1, weeks: 4, personas, oracle: { byId: new Map(personas.map((p) => [p.id, p])) } },
    flows,
  };
  return loveMetrics(res as never).assortativity.anxiousAvoidantDateShare;
}

describe("anxiousAvoidantDateShare base", () => {
  test("an adversary date does not dilute the real-real share", () => {
    const personas = [persona("a", "anxious"), persona("b", "avoidant"), persona("c", "secure"), persona("x", "secure", "scammer")];
    expect(share(personas, [date("a", "b"), date("c", "x")])).toBe(1);
  });

  test("a second real-real non-trap date still halves the share", () => {
    const personas = [persona("a", "anxious"), persona("b", "avoidant"), persona("c", "secure"), persona("d", "secure")];
    expect(share(personas, [date("a", "b"), date("c", "d")])).toBe(0.5);
  });
});
