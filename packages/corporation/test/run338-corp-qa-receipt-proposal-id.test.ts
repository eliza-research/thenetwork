import { describe, expect, test } from "vitest";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { BountiedAdultQaLoop } from "../src/self-evolution/qa-loop.ts";

describe("corp-qa-receipt-proposal-id", () => {
  test("corp-qa-receipt-proposal-id", () => {
    const loop = new BountiedAdultQaLoop({ engine: new SelfEvolutionEngine() });
    expect(loop.recruitAdultTester({ testerId: "t1", city: "Austin", ageEvidence: { birthDate: "1990-01-01" }, payoutRail: "stripe_connect_express", ytdPaidUsdCents: 0, w9OnFile: false, caAb5W2AgencyEnrolled: false, bountyUsdCents: 1000 }).ok).toBe(true);
    const receipt = { receiptId: "r1", testerId: "t1", storyId: "s1", specQaPassed: true, browserAgentTraceDigest: "abc", defects: [] };
    expect(loop.submitSpecQaReceipt("  ", receipt).ok).toBe(false);
    expect(loop.submitSpecQaReceipt(" p1 ", receipt).ok).toBe(true); expect(loop.getReceipts("p1")).toHaveLength(1); expect(loop.getReceipts(" p1 ")).toHaveLength(1);
  });
});
