import { describe, expect, test } from "vitest";
import { BountiedAdultQaLoop } from "../src/self-evolution/qa-loop.ts"; import { SelfEvolutionEngine } from "../src/self-evolution.ts";

describe("corp-qa-blank-proposal", () => {
  test("corp-qa-blank-proposal", () => {
    const loop = new BountiedAdultQaLoop({ engine: new SelfEvolutionEngine() } as never);
    loop.recruitAdultTester({ testerId: "t1", ageEvidence: { statedAge: 30 }, payoutRail: "stripe_connect_express", ytdPaidUsdCents: 0, bountyUsdCents: 100, w9OnFile: true, city: "nyc", caAb5W2AgencyEnrolled: false } as never);
    const receipt = { receiptId: "r1", testerId: "t1", storyId: "s1", browserAgentTraceDigest: "abc", specQaPassed: true, defects: [] };
    expect(loop.submitSpecQaReceipt("  ", receipt as never).ok).toBe(false);
    expect(loop.submitSpecQaReceipt("p1", { ...receipt, storyId: " " } as never).ok).toBe(false);
    expect(loop.submitSpecQaReceipt("p1", receipt as never).ok).toBe(true);
    expect(loop.submitSpecQaReceipt(" p2 ", { ...receipt, receiptId: "r2", storyId: " s1 " } as never).ok).toBe(true);
    expect(loop.getReceipts("p2")[0]?.storyId).toBe("s1");
  });
});
