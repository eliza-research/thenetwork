import { describe, expect, test } from "vitest";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { BountiedAdultQaLoop } from "../src/self-evolution/qa-loop.ts";

describe("corp-qa-padded-tester-receipt", () => {
  test("corp-qa-padded-tester-receipt", () => {
    const loop = new BountiedAdultQaLoop({ engine: new SelfEvolutionEngine() });
    expect(loop.recruitAdultTester({ testerId: "t1", city: "Austin", ageEvidence: { birthDate: "1990-01-01" }, payoutRail: "stripe_connect_express", ytdPaidUsdCents: 0, w9OnFile: false, caAb5W2AgencyEnrolled: false, bountyUsdCents: 1000 }).ok).toBe(true);
    expect(loop.submitSpecQaReceipt("p1", { receiptId: "r1", testerId: " t1 ", storyId: "s1", specQaPassed: true, browserAgentTraceDigest: "abc", defects: [] }).ok).toBe(true);
  });
});
