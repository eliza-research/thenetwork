import { describe, expect, test } from "vitest";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { BountiedAdultQaLoop } from "../src/self-evolution/qa-loop.ts";

describe("corp-qa-city-state-zip", () => {
  test("corp-qa-city-state-zip", () => {
    const loop = new BountiedAdultQaLoop({ engine: new SelfEvolutionEngine() });
    const res = loop.recruitAdultTester({ testerId: "t1", city: "San Francisco, CA 94110", ageEvidence: { statedAge: 30 }, payoutRail: "stripe_connect_express", ytdPaidUsdCents: 0, w9OnFile: true, caAb5W2AgencyEnrolled: false, bountyUsdCents: 100 } as never);
    expect(res.ok).toBe(false); if (!res.ok) expect(res.code).toBe("CA_AB5_W2_AGENCY_REQUIRED");
  });
});
