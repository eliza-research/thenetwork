import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { BountiedAdultQaLoop } from "../src/self-evolution/qa-loop.ts";

const START_MS = Date.parse("2026-12-01T12:00:00Z");
function makeLoop() {
  const clock = new SimClock(START_MS);
  const ageAuthority = new AgeAuthority({ clock });
  const engine = new SelfEvolutionEngine({ clock, ageAuthority });
  return new BountiedAdultQaLoop({ clock, ageAuthority, engine });
}

describe("QA receipt binds to one proposal", () => {
  test("the same receiptId cannot certify a second proposal", () => {
    const loop = makeLoop();
    expect(loop.recruitAdultTester({
      testerId: "nyc_1", city: "nyc",
      ageEvidence: { personId: "nyc_1", birthDate: "1991-08-20" },
      payoutRail: "stripe_connect_express",
      ytdPaidUsdCents: 0, w9OnFile: true, caAb5W2AgencyEnrolled: false, bountyUsdCents: 7500,
    }).ok).toBe(true);
    const receipt = {
      receiptId: "rcpt_1", testerId: "nyc_1", storyId: "story-1",
      specQaPassed: true, browserAgentTraceDigest: "sha256:trace", defects: [],
    };
    expect(loop.submitSpecQaReceipt("prop_1", receipt).ok).toBe(true);
    const again = loop.submitSpecQaReceipt("prop_2", receipt);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("DUPLICATE_QA_RECEIPT_ID");
    expect(loop.submitSpecQaReceipt("prop_2", { ...receipt, receiptId: "rcpt_2" }).ok).toBe(true);
  });
});
