import { describe, expect, test } from "vitest";
import { BountiedAdultQaLoop } from "../src/self-evolution/qa-loop.ts"; import { SelfEvolutionEngine } from "../src/self-evolution.ts";

describe("corp-qa-blank-city", () => {
  test("corp-qa-blank-city", () => {
    const loop = new BountiedAdultQaLoop({ engine: new SelfEvolutionEngine() } as never);
    const tester = { testerId: "t1", ageEvidence: { statedAge: 30 }, payoutRail: "stripe_connect_express", ytdPaidUsdCents: 0, bountyUsdCents: 100, w9OnFile: true, city: "  ", caAb5W2AgencyEnrolled: false };
    expect(loop.recruitAdultTester(tester as never).ok).toBe(false);
    expect(loop.recruitAdultTester({ ...tester, city: "nyc" } as never).ok).toBe(true);
  });
});
