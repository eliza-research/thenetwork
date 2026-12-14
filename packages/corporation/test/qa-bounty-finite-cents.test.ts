import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { BountiedAdultQaLoop, type AdultQaTester } from "../src/self-evolution/qa-loop.ts";

function tester(overrides: Partial<AdultQaTester>): AdultQaTester {
  return {
    testerId: "qa_cents_1",
    city: "nyc",
    ageEvidence: { personId: "qa_cents_1", birthDate: "1990-06-12" },
    payoutRail: "stripe_connect_express",
    ytdPaidUsdCents: 0,
    w9OnFile: false,
    caAb5W2AgencyEnrolled: false,
    bountyUsdCents: 7500,
    ...overrides,
  };
}

describe("bountied QA bounty cent validation", () => {
  test("NaN, negative and fractional cents cannot bypass the W-9 gate", () => {
    const clock = new SimClock(Date.UTC(2026, 11, 13, 5, 0, 0));
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new SelfEvolutionEngine({ clock, ageAuthority });
    const qa = new BountiedAdultQaLoop({ clock, ageAuthority, engine });

    for (const bad of [
      tester({ bountyUsdCents: Number.NaN }),
      tester({ ytdPaidUsdCents: Number.NaN, bountyUsdCents: 60_000 }),
      tester({ bountyUsdCents: -5000 }),
      tester({ ytdPaidUsdCents: 100.5 }),
      tester({ bountyUsdCents: Number.POSITIVE_INFINITY }),
    ]) {
      const res = qa.recruitAdultTester(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("INVALID_QA_BOUNTY");
    }

    expect(qa.recruitAdultTester(tester({})).ok).toBe(true);
  });
});
