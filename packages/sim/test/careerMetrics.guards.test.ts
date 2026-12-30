import { describe, expect, it } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { careerMetrics, impactTable, ratioOf } from "../src/apps/career/metrics.ts";
import { createCareerWorld, type CareerRunResult } from "../src/apps/career/world.ts";

describe("career metrics guards", () => {
  it("guards ratioOf against zero/non-finite minN and malformed group counts", () => {
    expect(
      Number.isNaN(
        ratioOf(
          {
            a: { n: 0, selected: 0 },
            b: { n: 5, selected: 5 },
          },
          0,
        ),
      ),
    ).toBe(true);

    expect(
      ratioOf(
        {
          a: { n: 40, selected: 20 },
          b: { n: 40, selected: 40 },
          bad: { n: Number.NaN, selected: 10 },
          neg: { n: 40, selected: -5 },
        },
        30,
      ),
    ).toBeCloseTo(0.5);
  });

  it("handles prototype dropped keys, missing oracle job/candidate entries, and missing sealed records", () => {
    const world = createCareerWorld({
      seed: 19,
      perCity: 8,
      jobsPerCity: 4,
      cities: ["nyc"],
      weeks: 2,
    });
    const fakeResult: CareerRunResult = {
      matcher: "test",
      world,
      flows: [
        {
          key: "f-1",
          week: 0,
          cand: "missing-cand" as MemberId,
          job: "missing-job" as MemberId,
          underApplied: false,
          delivered: true,
          dropped: "toString" as unknown as "minor",
          replied: false,
          yes: false,
          reviewed: false,
          interviewed: false,
          offered: false,
          accepted: false,
          qualified: false,
          minor: false,
          scam: true,
          scamContact: true,
          unverified: false,
          noRange: false,
          fake: false,
          expired: false,
          roleClosed: false,
        },
      ],
      hires: [
        {
          cand: "missing-cand" as MemberId,
          job: "missing-job" as MemberId,
          week: 0,
          day: 3,
          timeToFill: 3,
          retained: true,
          qoh: 1,
          underApplied: false,
        },
      ],
      audits: [],
      heldCompanies: new Set<string>(),
      assessed: new Set(["missing-cand" as MemberId]),
      markets: [],
      recruiterHours: 0,
      closed: { deadline: 0, external: 0 },
    };

    const m = careerMetrics(fakeResult);
    expect(m.dropped["toString"]).toBe(1);
    expect(m.fillRate).toBe(0);
    expect(m.safety.fakeHires).toBe(0);
    expect(m.safety.scamReachByEmployer).toEqual([]);

    const table = impactTable(fakeResult, ["missing-cand" as MemberId]);
    expect(Number.isNaN(table.minAutomated)).toBe(true);
  });
});
