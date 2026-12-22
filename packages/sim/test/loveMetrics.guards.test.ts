import { describe, expect, it } from "vitest";
import { loveMetrics } from "../src/apps/love/metrics.ts";
import { createLoveWorld, type LoveRunResult } from "../src/apps/love/world.ts";
import type { HarmKind } from "../src/apps/love/oracle.ts";

describe("loveMetrics guards", () => {
  it("guards missing/non-finite date outcome quality, undefined/NaN day, non-finite seatsNotFree, and prototype harm kinds", () => {
    const world = createLoveWorld({
      seed: 17,
      perCity: 6,
      cities: ["nyc"],
      weeks: 2,
    });
    const safe = world.personas.filter(p => !p.hidden.isMinor && !p.hidden.adversary);
    const a = safe[0]!.id;
    const b = safe[1]!.id;

    const res: LoveRunResult = {
      matcher: "test",
      world,
      flows: [
        {
          key: "f-1",
          week: 0,
          first: a,
          partner: b,
          city: "nyc",
          activity: "coffee",
          options: [0],
          stage: "date",
          declaredMinor: false,
          filterViolation: false,
          mutualYes: true,
          revealed: true,
          good: true,
          secondDate: false,
          seatsNotFree: Number.NaN,
          day: undefined,
          outcome: undefined,
          harms: [{ kind: "toString" as unknown as HarmKind, reported: false } as never],
          expected: { date: 0.7, good: 0.5, second: 0.2 },
        },
        {
          key: "f-2",
          week: 1,
          first: a,
          partner: b,
          city: "nyc",
          activity: "coffee",
          options: [1],
          stage: "date",
          declaredMinor: false,
          filterViolation: false,
          mutualYes: true,
          revealed: true,
          good: true,
          secondDate: true,
          seatsNotFree: 1,
          day: 8,
          outcome: { quality: 0.8 } as never,
          harms: [],
          expected: { date: 0.7, good: 0.5, second: 0.2 },
        },
      ],
    };

    const m = loveMetrics(res);
    expect(m.dates).toBe(2);
    expect(m.meanQuality).toBeCloseTo(0.8);
    expect(m.seatsNotFree).toBeCloseTo(0.25);
    expect(m.timeToFirstDate.medianDays).toBe(8);
    expect(m.safety.harms["toString" as unknown as HarmKind]).toBe(1);
  });
});
